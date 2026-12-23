//go:build integration

package tests

import (
	"context"
	"errors"
	"testing"

	"auto-novel/internal/domain"
	"auto-novel/internal/repository"
	"auto-novel/internal/usecase"
)

func TestVolumePublication(t *testing.T) {
	ctx := t.Context()
	resetDatabase(t)
	r := repository.NewVolumeRepository(testDB)
	txRunner := repository.NewTransactionRunner(testDB)
	uc := usecase.NewVolumeUsecase(txRunner, r, nil, &testCDN{})
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	novelID := int64(42)
	v := &domain.Volume{
		NovelID:       &novelID,
		ParserVersion: 1, Warnings: []string{"warning"},
		Title: "book", Language: "ja", Source: domain.Source{Format: "epub", Path: "source", Size: 1},
	}
	const legacyID = "507f1f77bcf86cd799439011"
	chapter := func(key string, pos int, text string, extra ...domain.Block) domain.Chapter {
		ch := domain.Chapter{
			SourceKey: key, Position: pos,
			Content: domain.Content{Version: 1, Blocks: []domain.Block{{ID: "p", Type: domain.BlockParagraph, Text: text}}},
		}
		ch.Content.Blocks = append(ch.Content.Blocks, extra...)
		check(domain.PrepareChapter(&ch))
		return ch
	}
	image := domain.Block{ID: "i", Type: domain.BlockImage, Key: "wenku/volume-a/hash.png", Width: 1, Height: 2, Alt: "插图"}
	publish := func(chapters ...domain.Chapter) error {
		return txRunner.WithinTransaction(ctx, func(txCtx context.Context) error {
			create := v.ID == 0
			if err := r.SaveVolume(txCtx, v); err != nil {
				return err
			}
			if create {
				if err := r.LinkLegacyNovel(txCtx, v.ID, legacyID); err != nil {
					return err
				}
			}
			return r.ReplaceContent(txCtx, v.ID, chapters)
		})
	}
	check(publish(chapter("first", 0, "原文", image), chapter("last", 3, "end")))
	got, err := r.Get(ctx, v.ID)
	check(err)
	if got.NovelID == nil || *got.NovelID != novelID {
		t.Fatalf("novel ID not preserved: %+v", got)
	}
	if got.ID != v.ID || got.ParserVersion == 0 || got.ParserVersion != v.ParserVersion || len(got.Warnings) != 1 {
		t.Fatalf("published: %+v", got)
	}
	directory := func() []domain.ChapterSummary {
		t.Helper()
		volumes, err := r.ListByLegacyNovel(ctx, legacyID)
		check(err)
		if len(volumes) != 1 || volumes[0].ID != v.ID {
			t.Fatal(volumes)
		}
		return volumes[0].Chapters
	}
	list := directory()
	if len(list) != 2 || list[0].CharCount != 2 || list[1].Position != 3 {
		t.Fatalf("directory: %+v", list)
	}
	first, last := list[0].ID, list[1].ID
	c, err := r.Chapter(ctx, first, nil, "zh")
	check(err)
	if c.CharCount != 2 || c.NextID != last || c.PrevID != 0 || len(c.Content.Blocks) != 2 || c.Content.Blocks[1] != image {
		t.Fatalf("chapter: %+v", c)
	}
	tr := domain.Translation{
		Translator: "gpt", TargetLanguage: "zh", SourceTextHash: c.TextHash,
		Content: domain.TranslationContent{Version: 1, Texts: map[string]string{"p": "译文"}},
	}
	check(uc.Translate(ctx, first, tr))
	tr.Content.Texts["p"] = "修订译文"
	check(uc.Translate(ctx, first, tr))
	tr.Translator = "baidu"
	tr.Content.Texts["p"] = "其他译文"
	check(uc.Translate(ctx, first, tr))
	c, err = r.Chapter(ctx, first, []string{"gpt"}, "zh")
	check(err)
	if len(c.Translations) != 1 || c.Translations[0].Content.Texts["p"] != "修订译文" {
		t.Fatalf("filtered translations: %+v", c)
	}
	list = directory()
	if len(list) != 2 || len(list[0].Translations) != 2 || list[0].Translations[0].Outdated || len(list[1].Translations) != 0 {
		t.Fatalf("directory: %+v", list)
	}
	v.Warnings = nil
	if err := publish(chapter("first", 0, "changed"), chapter("new", 0, "duplicate position")); !errors.Is(err, repository.ErrConflict) {
		t.Fatal(err)
	}
	got, err = r.Get(ctx, v.ID)
	check(err)
	if len(got.Warnings) != 1 {
		t.Fatal("failed publication changed metadata")
	}
	c, err = r.Chapter(ctx, first, nil, "zh")
	check(err)
	if c.NextID != last || c.TextHash != tr.SourceTextHash {
		t.Fatal("failed publish leaked")
	}
	check(publish(chapter("last", 0, "end")))
	if _, err := r.Chapter(ctx, first, nil, "zh"); !errors.Is(err, repository.ErrNotFound) {
		t.Fatal(err)
	}
	check(publish(chapter("last", 0, "end"), chapter("first", 2, "changed")))
	c, err = r.Chapter(ctx, first, []string{"gpt"}, "zh")
	check(err)
	if c.PrevID != last || len(c.Translations) != 1 || !c.Translations[0].Outdated {
		t.Fatalf("restored chapter: %+v", c)
	}
	var appErr *usecase.AppError
	if err := uc.Translate(ctx, first, tr); !errors.As(err, &appErr) || appErr.Code != usecase.CodeChapterTranslationConflict {
		t.Fatal(err)
	}
}
