package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"auto-novel/internal/domain"
	"auto-novel/internal/httpx"
	"auto-novel/internal/usecase"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"
)

type volumeStub struct {
	volume     domain.Volume
	chapter    domain.Chapter
	translated domain.Translation
	err        error
}

func (s *volumeStub) Upload(_ context.Context, name, title, language string, r io.Reader) (*domain.Volume, error) {
	data, err := io.ReadAll(r)
	if err != nil || name != "book.txt" || title != "本" || language != "ja" || string(data) != "本文" {
		return nil, usecase.Invalid(usecase.CodeVolumeInvalid, "卷文件无效")
	}
	return &s.volume, s.err
}

func (s *volumeStub) Get(context.Context, int64) (*domain.Volume, error)     { return &s.volume, s.err }
func (s *volumeStub) Reparse(context.Context, int64) (*domain.Volume, error) { return &s.volume, s.err }
func (s *volumeStub) List(context.Context, int64) ([]domain.ChapterSummary, error) {
	c := domain.ChapterSummary{ID: s.chapter.ID, Title: s.chapter.Title}
	for _, t := range s.chapter.Translations {
		c.Translations = append(c.Translations, domain.TranslationStatus{Translator: t.Translator, TargetLanguage: t.TargetLanguage, Outdated: t.Outdated})
	}
	return []domain.ChapterSummary{c}, s.err
}
func (s *volumeStub) TranslationSource(context.Context, int64) (*domain.Chapter, error) {
	return &s.chapter, s.err
}
func (s *volumeStub) Chapter(_ context.Context, id int64, translators []string, language string) (*domain.Chapter, error) {
	c := s.chapter
	if id != c.ID || language != "zh" {
		return nil, usecase.Invalid(usecase.CodeChapterTranslationInvalid, "参数无效")
	}
	if len(translators) == 0 {
		c.Translations = nil
	} else if !reflect.DeepEqual(translators, []string{"gpt", "sakura"}) {
		return nil, usecase.Invalid(usecase.CodeChapterTranslationInvalid, "翻译器无效")
	}
	return &c, s.err
}
func (s *volumeStub) Translate(_ context.Context, id int64, tr domain.Translation) error {
	if id != s.chapter.ID {
		return usecase.NotFound(usecase.CodeChapterNotFound, "章节不存在")
	}
	s.translated = tr
	return s.err
}

func serveVolume(t *testing.T, uc volumeUsecase, role string, req *http.Request, status int) string {
	t.Helper()
	h := NewVolumeHandler(uc)
	r := chi.NewRouter()
	r.Use(httpx.RequireAdmin)
	r.Route("/v1/wenku", h.RegisterRoutes)
	r.Route("/v1/admin/wenku", h.RegisterAdminRoutes)
	if role != "" {
		token := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"uid": 1, "sub": "tester", "role": role, "crat": 1})
		signed, err := token.SignedString([]byte(httpx.AccessTokenSecret))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+signed)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != status {
		t.Fatalf("%s %s: got %d, want %d: %s", req.Method, req.URL, rec.Code, status, rec.Body.String())
	}
	return rec.Body.String()
}

func checkJSON(t *testing.T, body, expected string) {
	t.Helper()
	var got, want any
	if json.Unmarshal([]byte(body), &got) != nil || json.Unmarshal([]byte(expected), &want) != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %s, want %s", body, expected)
	}
}

func TestVolumeAuthorizationAndErrors(t *testing.T) {
	for method, path := range map[string]string{"GET": "/v1/wenku/volume/1", "POST": "/v1/admin/wenku/volume/1/reparse"} {
		serveVolume(t, nil, "", httptest.NewRequest(method, path, nil), 401)
		serveVolume(t, nil, "member", httptest.NewRequest(method, path, nil), 403)
	}
	serveVolume(t, nil, "admin", httptest.NewRequest("GET", "/v1/wenku/chapter/0", nil), 400)
	for err, status := range map[error]int{
		usecase.Invalid(usecase.CodeVolumeInvalid, "无效"):                       400,
		usecase.NotFound(usecase.CodeVolumeNotFound, "不存在"):                    404,
		usecase.Conflict(usecase.CodeVolumeConflict, "冲突"):                     409,
		usecase.TooLarge(usecase.CodeVolumeTooLarge, "过大"):                     413,
		usecase.UnsupportedFormat(usecase.CodeVolumeFormatUnsupported, "格式错误"): 415,
	} {
		s := &volumeStub{err: fmt.Errorf("wrapped: %w", err)}
		serveVolume(t, s, "admin", httptest.NewRequest("POST", "/v1/admin/wenku/volume/1/reparse", nil), status)
	}
}

func TestVolumeUploadAndDiagnostics(t *testing.T) {
	s := &volumeStub{volume: domain.Volume{ID: 9007199254740993, ChapterCount: 1, Source: domain.Source{Name: "book.txt", Path: "private", Size: 6}}}
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	file, err := form.CreateFormFile("file", "book.txt")
	if err != nil {
		t.Fatal(err)
	}
	io.WriteString(file, "本文")
	form.WriteField("language", "ja")
	form.WriteField("title", "本")
	form.Close()
	req := httptest.NewRequest("POST", "/v1/wenku/volume", &body)
	req.Header.Set("Content-Type", form.FormDataContentType())
	const want = `{"id":"9007199254740993","title":"","language":"","chapterCount":1,"originalFilename":"book.txt","size":6,"parserVersion":0,"warnings":[]}`
	checkJSON(t, serveVolume(t, s, "admin", req, 201), want)
	path := "/wenku/volume/9007199254740993"
	checkJSON(t, serveVolume(t, s, "admin", httptest.NewRequest("GET", "/v1"+path, nil), 200), want)
	serveVolume(t, s, "admin", httptest.NewRequest("GET", "/v1/admin"+path+"/import", nil), 404)
	checkJSON(t, serveVolume(t, s, "admin", httptest.NewRequest("POST", "/v1/admin"+path+"/reparse", nil), 200), want)
}

func TestChapterViewsAndTranslation(t *testing.T) {
	s := &volumeStub{chapter: domain.Chapter{
		ID: 2, VolumeID: 1, NextID: 3, Title: "本", TextHash: "hash",
		Content: domain.Content{Version: 1, Blocks: []domain.Block{
			{ID: "a", Type: domain.BlockHeading, Text: "一"}, {ID: "b", Type: domain.BlockImage, URL: "/image", Width: 8, Height: 9}, {ID: "c", Type: domain.BlockParagraph, Text: "文"},
		}},
		Translations: []domain.Translation{
			{Translator: "gpt", TargetLanguage: "zh", Outdated: true, Title: "过期"},
			{Translator: "sakura", TargetLanguage: "zh", Title: "书", Content: domain.TranslationContent{Version: 1, Texts: map[string]string{"c": "文本"}}},
		},
	}}
	get := func(path string) string {
		return serveVolume(t, s, "admin", httptest.NewRequest("GET", "/v1/wenku"+path, nil), 200)
	}
	checkJSON(t, get("/volume/1/chapter"), `{"volumeId":"1","chapters":[{"id":"2","position":0,"title":"本","charCount":0,"translations":[
		{"translator":"gpt","targetLanguage":"zh","outdated":true},{"translator":"sakura","targetLanguage":"zh","outdated":false}]}]}`)
	const chapter = `{"id":"2","volumeId":"1","prevId":null,"nextId":"3","title":"本","content":{"version":1,"blocks":[
		{"id":"a","type":"heading","text":"一"},{"id":"b","type":"image","url":"/image","width":8,"height":9},{"id":"c","type":"paragraph","text":"文"}]},
		"translations":`
	checkJSON(t, get("/chapter/2"), chapter+`{}}`)
	checkJSON(t, get("/chapter/2?translators=gpt,sakura&targetLanguage=zh"), chapter+`{"gpt":{"outdated":true},
		"sakura":{"outdated":false,"targetLanguage":"zh","title":"书","content":{"version":1,"texts":{"c":"文本"}}}}}`)
	checkJSON(t, get("/chapter/2/translation-source"), `{"chapterId":"2","title":"本","textHash":"hash","blocks":[
		{"id":"a","type":"heading","text":"一"},{"id":"c","type":"paragraph","text":"文"}]}`)
	req := httptest.NewRequest("PUT", "/v1/wenku/chapter/2/translation/gpt", strings.NewReader(`{"sourceTextHash":"hash","content":{"version":1,"texts":{"c":"文本"}}}`))
	req.Header.Set("Content-Type", "application/json")
	serveVolume(t, s, "admin", req, 204)
	if tr := s.translated; tr.Translator != "gpt" || tr.TargetLanguage != "zh" || tr.SourceTextHash != "hash" || tr.Content.Texts["c"] != "文本" {
		t.Fatalf("unexpected translation: %+v", tr)
	}
}
