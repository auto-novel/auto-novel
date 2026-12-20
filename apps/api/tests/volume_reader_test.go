//go:build integration

package tests

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"auto-novel/internal/handler"
	"auto-novel/internal/httpx"
	"auto-novel/internal/repository"
	"auto-novel/internal/usecase"

	"github.com/go-chi/chi/v5"
	"github.com/golang-jwt/jwt/v5"
)

type testCDN struct{ offline atomic.Bool }

func (c *testCDN) PutImage(context.Context, string, string, []byte) error {
	if c.offline.Load() {
		return errors.New("offline")
	}
	return nil
}
func (c *testCDN) PublicURL(key string) string { return "https://test.invalid/" + key }

func TestReaderRoundTrip(t *testing.T) {
	resetDatabase(t)
	root := t.TempDir()
	files, err := repository.NewSourceStore(root)
	if err != nil {
		t.Fatal(err)
	}
	cdn := &testCDN{}
	uc := usecase.NewVolumeUsecase(repository.NewTransactionRunner(testDB), repository.NewVolumeRepository(testDB), files, cdn)
	h := handler.NewVolumeHandler(uc)
	router := chi.NewRouter()
	router.Use(httpx.RequireAdmin)
	router.Route("/v1/wenku", h.RegisterRoutes)
	router.Route("/v1/admin/wenku", h.RegisterAdminRoutes)
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"uid": 1, "sub": "tester", "role": "admin", "crat": 1})
	signed, err := token.SignedString([]byte(httpx.AccessTokenSecret))
	if err != nil {
		t.Fatal(err)
	}
	serve := func(req *http.Request, status int) string {
		t.Helper()
		req.Header.Set("Authorization", "Bearer "+signed)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s %s: got %d, want %d: %s", req.Method, req.URL, rec.Code, status, rec.Body.String())
		}
		return rec.Body.String()
	}
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	if err := form.WriteField("language", "ja"); err != nil {
		t.Fatal(err)
	}
	file, err := form.CreateFormFile("file", "sample.epub")
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	var pic bytes.Buffer
	if err := png.Encode(&pic, image.NewRGBA(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{
		"META-INF/container.xml": `<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>`,
		"book.opf":               `<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="p" href="p.png" media-type="image/png"/></manifest><spine><itemref idref="a"/></spine></package>`,
		"a.xhtml":                `<html><body><p>原文</p><img src="p.png"/></body></html>`, "p.png": pic.String(),
	} {
		w, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = w.Write([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := form.Close(); err != nil {
		t.Fatal(err)
	}
	upload := func(status int) string {
		req := httptest.NewRequest("POST", "/v1/wenku/volume", bytes.NewReader(body.Bytes()))
		req.Header.Set("Content-Type", form.FormDataContentType())
		return serve(req, status)
	}
	cdn.offline.Store(true)
	upload(500)
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
	var count int
	if err := testDB.QueryRow("SELECT count(*) FROM wenku_volume").Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
	cdn.offline.Store(false)
	var v struct{ ID string }
	if err := json.Unmarshal([]byte(upload(201)), &v); err != nil {
		t.Fatal(err)
	}
	path := "/v1/wenku/volume/" + v.ID
	get := func(url string) string {
		return serve(httptest.NewRequest("GET", url, nil), 200)
	}
	var toc struct{ Chapters []struct{ ID string } }
	if err := json.Unmarshal([]byte(get(path+"/chapter")), &toc); err != nil || len(toc.Chapters) != 1 {
		t.Fatal(err, toc)
	}
	chapter := "/v1/wenku/chapter/" + toc.Chapters[0].ID
	var src struct {
		TextHash string
		Blocks   []struct{ ID string }
	}
	if err := json.Unmarshal([]byte(get(chapter+"/translation-source")), &src); err != nil || len(src.Blocks) != 1 {
		t.Fatal(err, src)
	}
	payload := `{"sourceTextHash":"` + src.TextHash + `","content":{"version":1,"texts":{"` + src.Blocks[0].ID + `":"译文"}}}`
	req := httptest.NewRequest("PUT", chapter+"/translation/gpt", strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	serve(req, 204)
	read := func() string { return get(chapter + "?translators=gpt") }
	published := read()
	hash := fmt.Sprintf("%x", sha256.Sum256(pic.Bytes()))
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
	volumeKey := strings.TrimSuffix(entries[0].Name(), ".epub")
	url := "https://test.invalid/wenku/" + volumeKey + "/" + hash + ".png"
	if strings.Contains(published, `"key":`) || strings.Contains(published, `"assets":`) {
		t.Fatal(published)
	}
	for _, value := range []string{"原文", "译文", `"width":3`, `"height":2`, url} {
		if !strings.Contains(published, value) {
			t.Fatal(published)
		}
	}
	for _, status := range []int{500, 200} {
		cdn.offline.Store(status == 500)
		serve(httptest.NewRequest("POST", "/v1/admin/wenku/volume/"+v.ID+"/reparse", nil), status)
		if read() != published {
			t.Fatalf("reparse (%d) changed the last published version", status)
		}
	}
	var other struct{ ID string }
	if err := json.Unmarshal([]byte(upload(201)), &other); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(get("/v1/wenku/volume/"+other.ID+"/chapter")), &toc); err != nil || len(toc.Chapters) != 1 {
		t.Fatal(err, toc)
	}
	second := get("/v1/wenku/chapter/" + toc.Chapters[0].ID)
	if strings.Contains(second, url) || !strings.Contains(second, "/"+hash+".png") {
		t.Fatalf("expected the same image under a different volume prefix: %s", second)
	}
}
