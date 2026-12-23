package usecase

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"strings"
	"testing"

	"auto-novel/internal/domain"
	"auto-novel/internal/repository"
)

type imageSink struct {
	keys []string
	err  error
}

type failedCommit struct{ err error }

func TestVolumeBusinessErrors(t *testing.T) {
	for _, tc := range []struct {
		mapError func(error, string) error
		cause    error
		kind     ErrorKind
		code     string
	}{
		{volumeError, repository.ErrNotFound, KindNotFound, CodeVolumeNotFound},
		{chapterError, repository.ErrNotFound, KindNotFound, CodeChapterNotFound},
		{volumeError, domain.ErrVolumeTooLarge, KindTooLarge, CodeVolumeTooLarge},
		{volumeError, domain.ErrVolumeFormat, KindUnsupportedFormat, CodeVolumeFormatUnsupported},
		{chapterError, domain.ErrInvalidVolume, KindInvalid, CodeChapterTranslationInvalid},
	} {
		err := tc.mapError(fmt.Errorf("wrapped: %w", tc.cause), "test")
		var app *AppError
		if !errors.As(err, &app) || app.Kind != tc.kind || app.Code != tc.code {
			t.Errorf("%s: got %#v", tc.code, err)
		}
	}
}

func (tx failedCommit) WithinTransaction(ctx context.Context, fn func(context.Context) error) error {
	if err := fn(ctx); err != nil {
		return err
	}
	return tx.err
}

type publicationStub struct{ repository.VolumeRepository }

type blockedVolume struct {
	repository.VolumeRepository
	started chan struct{}
}

func (r blockedVolume) Get(ctx context.Context, id int64) (*domain.Volume, error) {
	close(r.started)
	<-ctx.Done()
	return nil, ctx.Err()
}

func TestConcurrentReparse(t *testing.T) {
	r := blockedVolume{started: make(chan struct{})}
	u := NewVolumeUsecase(failedCommit{}, r, nil, nil)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := u.Reparse(ctx, 1); done <- err }()
	<-r.started
	var app *AppError
	if _, err := u.Reparse(ctx, 1); !errors.As(err, &app) || app.Code != CodeVolumeConflict {
		t.Fatal(err)
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, busy := u.reparsing.Load(int64(1)); busy {
		t.Fatal("cancelled request kept the volume locked")
	}
}

func (publicationStub) SaveVolume(context.Context, *domain.Volume) error { return nil }

func (publicationStub) ReplaceContent(context.Context, int64, []domain.Chapter) error {
	return nil
}

func (publicationStub) LinkLegacyNovel(context.Context, int64, string) error {
	return nil
}

func TestUploadRequiresLegacyNovel(t *testing.T) {
	uc := &VolumeUsecase{}
	for _, id := range []string{"", "123", "507f1f77bcf86cd79943901z"} {
		input := UploadVolumeInput{Filename: "book.txt", Language: "ja", NovelID: id}
		v, err := uc.Upload(t.Context(), input, strings.NewReader("本文"))
		var app *AppError
		if v != nil || !errors.As(err, &app) || app.Kind != KindInvalid || app.Code != CodeVolumeInvalid {
			t.Fatalf("novelId=%q: got %v, %v", id, v, err)
		}
	}
}

func TestUploadSourceLifetime(t *testing.T) {
	root := t.TempDir()
	files, err := repository.NewSourceStore(root)
	if err != nil {
		t.Fatal(err)
	}
	commitErr := errors.New("commit response lost")
	uc := NewVolumeUsecase(failedCommit{commitErr}, publicationStub{}, files, nil)
	input := UploadVolumeInput{Filename: "bad.epub", Language: "ja", NovelID: "507f1f77bcf86cd799439011"}
	_, err = uc.Upload(t.Context(), input, strings.NewReader("oops"))
	var app *AppError
	if !errors.As(err, &app) || app.Code != CodeVolumeFormatUnsupported {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
	input.Filename = "book.txt"
	v, err := uc.Upload(t.Context(), input, strings.NewReader("本文"))
	if v != nil || !errors.Is(err, commitErr) {
		t.Fatal(v, err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
}

func (s *imageSink) PutImage(_ context.Context, key, _ string, _ []byte) error {
	s.keys = append(s.keys, key)
	return s.err
}
func (s *imageSink) PublicURL(key string) string { return "https://example.org/" + key }

func TestReferencedImageUpload(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 2, 3))); err != nil {
		t.Fatal(err)
	}
	sink := &imageSink{}
	uc := &VolumeUsecase{images: sink}
	book := func(second []byte) *domain.ParsedVolume {
		return &domain.ParsedVolume{
			Chapters: []domain.Chapter{{SourceKey: "one", Content: domain.Content{Version: 1, Blocks: []domain.Block{
				{ID: "1", Type: domain.BlockImage, Key: "a"}, {ID: "2", Type: domain.BlockImage, Key: "b"},
			}}}},
			Images: map[string][]byte{"a": buf.Bytes(), "b": second, "unused": []byte("not for publication")},
		}
	}
	if _, err := prepare(t.Context(), "volume-a", book([]byte("<svg/>"))); !errors.Is(err, domain.ErrVolumeFormat) {
		t.Fatalf("invalid batch: %v %v", sink.keys, err)
	}
	p, err := prepare(t.Context(), "volume-a", book(buf.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(buf.Bytes()))
	key := "wenku/volume-a/" + hash + ".png"
	blocks := p.Chapters[0].Content.Blocks
	if len(p.images) != 1 || blocks[0].Key != key || blocks[1].Key != key || blocks[0].Width != 2 || blocks[1].Height != 3 {
		t.Fatalf("bad image mapping: %+v", blocks)
	}
	if err := uc.uploadImages(t.Context(), p.images); err != nil || len(sink.keys) != 1 || sink.keys[0] != key {
		t.Fatalf("bad upload: %v %v", sink.keys, err)
	}
	sink.err = errors.New("R2 offline")
	if err := uc.uploadImages(t.Context(), p.images); !errors.Is(err, sink.err) {
		t.Fatal(err)
	}
}
