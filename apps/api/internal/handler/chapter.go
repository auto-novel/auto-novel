package handler

import (
	"cmp"
	"net/http"
	"strings"

	"auto-novel/internal/domain"
	"auto-novel/internal/httpx"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/render"
)

func chapterItems(chapters []domain.ChapterSummary) []render.M {
	items := make([]render.M, len(chapters))
	for i, c := range chapters {
		translations := make([]render.M, len(c.Translations))
		for j, t := range c.Translations {
			translations[j] = render.M{"translator": t.Translator, "targetLanguage": t.TargetLanguage, "outdated": t.Outdated}
		}
		items[i] = render.M{
			"id": decimalID(c.ID), "position": c.Position, "title": c.Title,
			"charCount": c.CharCount, "translations": translations,
		}
	}
	return items
}

func adjacentID(id int64) *string {
	if id == 0 {
		return nil
	}
	s := decimalID(id)
	return &s
}

func (h *volumeHandler) getChapter(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.ParseParamPositiveInt(r, "id", "章节 ID")
	if err != nil {
		return err
	}
	query := r.URL.Query()
	var translators []string
	if names := query.Get("translators"); names != "" {
		translators = strings.Split(names, ",")
	}
	c, err := h.uc.Chapter(r.Context(), id, translators, cmp.Or(query.Get("targetLanguage"), "zh"))
	if err != nil {
		return transportError(err)
	}
	translations := make(render.M, len(c.Translations))
	for _, t := range c.Translations {
		if t.Outdated {
			translations[t.Translator] = render.M{"outdated": true}
			continue
		}
		translations[t.Translator] = render.M{
			"outdated": false, "targetLanguage": t.TargetLanguage, "title": t.Title, "content": t.Content,
		}
	}
	render.JSON(w, r, render.M{
		"novelId": c.LegacyNovelID, "volumeTitle": c.VolumeTitle, "textHash": c.TextHash,
		"id": decimalID(c.ID), "volumeId": decimalID(c.VolumeID), "title": c.Title,
		"prevId": adjacentID(c.PrevID), "nextId": adjacentID(c.NextID),
		"content": c.Content, "translations": translations,
	})
	return nil
}

type translationInput struct {
	TargetLanguage string                    `json:"targetLanguage"`
	SourceTextHash string                    `json:"sourceTextHash" validate:"required"`
	Title          string                    `json:"title"`
	GlossaryHash   string                    `json:"glossaryHash"`
	Content        domain.TranslationContent `json:"content" validate:"required"`
}

func (h *volumeHandler) translate(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.ParseParamPositiveInt(r, "id", "章节 ID")
	if err != nil {
		return err
	}
	input, err := httpx.Body[translationInput](r)
	if err != nil {
		return err
	}
	err = h.uc.Translate(r.Context(), id, domain.Translation{
		Translator: chi.URLParam(r, "translator"), TargetLanguage: cmp.Or(input.TargetLanguage, "zh"),
		SourceTextHash: input.SourceTextHash, Title: input.Title, GlossaryHash: input.GlossaryHash,
		Content: input.Content,
	})
	if err != nil {
		return transportError(err)
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
