package usecase

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"log/slog"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"auto-novel/internal/domain"
	"auto-novel/internal/parser"
	"auto-novel/internal/repository"
	_ "golang.org/x/image/webp"
	"golang.org/x/sync/errgroup"
)

const parserVersion = 4

const (
	CodeVolumeInvalid              = "volume.invalid"
	CodeVolumeNotFound             = "volume.not_found"
	CodeVolumeConflict             = "volume.conflict"
	CodeVolumeTooLarge             = "volume.too_large"
	CodeVolumeFormatUnsupported    = "volume.format_unsupported"
	CodeChapterNotFound            = "chapter.not_found"
	CodeChapterTranslationInvalid  = "chapter.translation_invalid"
	CodeChapterTranslationConflict = "chapter.translation_conflict"
)

func volumeError(err error, operation string) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, repository.ErrNotFound):
		return NotFound(CodeVolumeNotFound, "卷不存在")
	case errors.Is(err, repository.ErrConflict), errors.Is(err, domain.ErrVolumeConflict):
		return Conflict(CodeVolumeConflict, "卷状态冲突")
	case errors.Is(err, domain.ErrInvalidVolume):
		return Invalid(CodeVolumeInvalid, "卷文件无效")
	case errors.Is(err, domain.ErrVolumeTooLarge):
		return TooLarge(CodeVolumeTooLarge, "卷文件过大")
	case errors.Is(err, domain.ErrVolumeFormat):
		return UnsupportedFormat(CodeVolumeFormatUnsupported, "不支持的卷文件格式")
	default:
		return fmt.Errorf("volume.%s: %w", operation, err)
	}
}

func chapterError(err error, operation string) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, repository.ErrNotFound):
		return NotFound(CodeChapterNotFound, "章节不存在")
	case errors.Is(err, domain.ErrInvalidVolume):
		return Invalid(CodeChapterTranslationInvalid, "章节译文无效")
	case errors.Is(err, domain.ErrVolumeConflict), errors.Is(err, repository.ErrConflict):
		return Conflict(CodeChapterTranslationConflict, "章节版本冲突，请重新获取原文")
	default:
		return fmt.Errorf("chapter.%s: %w", operation, err)
	}
}

type ImageStorage interface {
	PutImage(context.Context, string, string, []byte) error
	PublicURL(string) string
}

type VolumeUsecase struct {
	tx        repository.TransactionRunner
	repo      repository.VolumeRepository
	files     *repository.SourceStore
	images    ImageStorage
	reparsing sync.Map // volume ID -> struct{}; a single API owns the local source directory
}

func NewVolumeUsecase(tx repository.TransactionRunner, repo repository.VolumeRepository, files *repository.SourceStore, images ImageStorage) *VolumeUsecase {
	if tx == nil {
		panic("volume usecase requires a transaction runner")
	}
	return &VolumeUsecase{tx: tx, repo: repo, files: files, images: images}
}

type PublishedVolume struct {
	domain.Volume
	ChapterCount int
}

func (u *VolumeUsecase) Reparse(ctx context.Context, id int64) (*PublishedVolume, error) {
	if _, busy := u.reparsing.LoadOrStore(id, struct{}{}); busy {
		return nil, Conflict(CodeVolumeConflict, "卷正在重新解析")
	}
	defer u.reparsing.Delete(id)
	v, err := u.repo.Get(ctx, id)
	if err != nil {
		return nil, volumeError(err, "Get")
	}
	return u.process(ctx, *v, "")
}

func (u *VolumeUsecase) Chapter(ctx context.Context, id int64, translators []string, language string) (*domain.Chapter, error) {
	if language == "" {
		language = "zh"
	}
	if language != "zh" {
		return nil, Invalid(CodeChapterTranslationInvalid, "不支持的目标语言")
	}
	for _, name := range translators {
		if !domain.ValidTranslator(name) {
			return nil, Invalid(CodeChapterTranslationInvalid, "不支持的翻译器")
		}
	}
	c, err := u.repo.Chapter(ctx, id, translators, language)
	if err != nil {
		return nil, chapterError(err, "Get")
	}
	for i := range c.Content.Blocks {
		b := &c.Content.Blocks[i]
		if b.Type == domain.BlockImage {
			b.URL, b.Key = u.images.PublicURL(b.Key), ""
		}
	}
	return c, nil
}

func (u *VolumeUsecase) Translate(ctx context.Context, id int64, t domain.Translation) error {
	err := u.tx.WithinTransaction(ctx, func(txCtx context.Context) error {
		chapter, err := u.repo.LockChapter(txCtx, id)
		if err != nil {
			return err
		}
		if err := domain.ValidateTranslation(chapter, t); err != nil {
			return err
		}
		return u.repo.SaveTranslation(txCtx, id, t)
	})
	return chapterError(err, "Translate")
}

var mongoObjectID = regexp.MustCompile(`^[0-9a-fA-F]{24}$`)

func normalizeLegacyNovelID(novelID string) (string, error) {
	if !mongoObjectID.MatchString(novelID) {
		return "", Invalid(CodeVolumeInvalid, "小说 ID 无效")
	}
	return strings.ToLower(novelID), nil
}

func (u *VolumeUsecase) ListByNovel(ctx context.Context, novelID string) ([]domain.VolumeDirectory, error) {
	legacyNovelID, err := normalizeLegacyNovelID(novelID)
	if err != nil {
		return nil, err
	}
	volumes, err := u.repo.ListByLegacyNovel(ctx, legacyNovelID)
	return volumes, volumeError(err, "ListByNovel")
}

type UploadVolumeInput struct {
	Filename string
	Title    string
	Language string
	NovelID  string
}

func (u *VolumeUsecase) Upload(ctx context.Context, input UploadVolumeInput, r io.Reader) (*PublishedVolume, error) {
	legacyNovelID, err := normalizeLegacyNovelID(input.NovelID)
	if err != nil {
		return nil, err
	}
	if input.Language != "ja" && input.Language != "zh" {
		return nil, Invalid(CodeVolumeInvalid, "language 必须为 ja 或 zh")
	}
	title := strings.TrimSpace(input.Title)
	if title == "" {
		name := filepath.Base(input.Filename)
		title = strings.TrimSpace(strings.TrimSuffix(name, filepath.Ext(name)))
	}
	if title == "" {
		return nil, Invalid(CodeVolumeInvalid, "卷标题不能为空")
	}
	src, err := u.files.Save(input.Filename, r)
	if err != nil {
		return nil, volumeError(err, "SaveSource")
	}
	return u.process(ctx, domain.Volume{Title: title, Language: input.Language, Source: src}, legacyNovelID)
}

func (u *VolumeUsecase) parse(ctx context.Context, src domain.Source) (*preparedVolume, error) {
	f, err := u.files.Open(src)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, src.Size+1))
	if err != nil {
		return nil, err
	}
	if n != src.Size || fmt.Sprintf("%x", h.Sum(nil)) != src.Hash {
		return nil, domain.ErrVolumeConflict
	}
	parsed, err := parser.Parse(ctx, f, src.Size, src.Format)
	if err != nil {
		return nil, err
	}
	volumeKey := strings.TrimSuffix(src.Path, filepath.Ext(src.Path))
	return prepare(ctx, volumeKey, parsed)
}

func (u *VolumeUsecase) process(parent context.Context, v domain.Volume, legacyNovelID string) (*PublishedVolume, error) {
	create := v.ID == 0
	// Once the callback succeeds, a lost COMMIT response does not imply rollback.
	discard := create
	defer func() {
		if discard {
			if err := u.files.Discard(v.Source); err != nil {
				slog.Error("Discard unregistered source", "err", err)
			}
		}
	}()
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	p, err := u.parse(ctx, v.Source)
	if err != nil {
		return nil, volumeError(err, "Parse")
	}
	v.ParserVersion, v.Warnings = parserVersion, p.Warnings
	if err := u.uploadImages(ctx, p.images); err != nil {
		return nil, volumeError(err, "UploadImages")
	}
	err = u.tx.WithinTransaction(ctx, func(txCtx context.Context) error {
		if err := u.repo.SaveVolume(txCtx, &v); err != nil {
			return err
		}
		if create {
			if err := u.repo.LinkLegacyNovel(txCtx, v.ID, legacyNovelID); err != nil {
				return err
			}
		}
		if err := u.repo.ReplaceContent(txCtx, v.ID, p.Chapters); err != nil {
			return err
		}
		discard = false
		return nil
	})
	if err != nil {
		if create && !discard {
			slog.Warn("Commit outcome unknown; retaining source", "volume", v.ID, "path", v.Source.Path)
		}
		return nil, volumeError(err, "Publish")
	}
	return &PublishedVolume{Volume: v, ChapterCount: len(p.Chapters)}, nil
}

type volumeImage struct {
	key, mime     string
	width, height int
	data          []byte
}

func imageMetadata(volumeKey string, data []byte) (volumeImage, error) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return volumeImage{}, domain.ErrVolumeFormat
	}
	if cfg.Width > 50_000_000/cfg.Height {
		return volumeImage{}, domain.ErrVolumeTooLarge
	}
	switch format {
	case "jpeg", "png", "webp", "gif":
	default:
		return volumeImage{}, domain.ErrVolumeFormat
	}
	ext := format
	if ext == "jpeg" {
		ext = "jpg"
	}
	return volumeImage{
		key:  fmt.Sprintf("wenku/%s/%x.%s", volumeKey, sha256.Sum256(data), ext),
		mime: "image/" + format, width: cfg.Width, height: cfg.Height, data: data,
	}, nil
}

type preparedVolume struct {
	Chapters []domain.Chapter
	Warnings []string
	images   map[string]volumeImage
}

func prepare(ctx context.Context, volumeKey string, parsed *domain.ParsedVolume) (*preparedVolume, error) {
	p := &preparedVolume{Chapters: parsed.Chapters, Warnings: parsed.Warnings, images: make(map[string]volumeImage)}
	refs := make(map[string]volumeImage)
	seen := make(map[string]bool)
	for i := range p.Chapters {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		c := &p.Chapters[i]
		if seen[c.SourceKey] {
			return nil, domain.ErrInvalidVolume
		}
		seen[c.SourceKey] = true
		c.Position = i
		for j := range c.Content.Blocks {
			b := &c.Content.Blocks[j]
			if b.Type != domain.BlockImage {
				continue
			}
			img, ok := refs[b.Key]
			if !ok {
				var err error
				img, err = imageMetadata(volumeKey, parsed.Images[b.Key])
				if err != nil {
					return nil, err
				}
				refs[b.Key] = img
				p.images[img.key] = img
			}
			b.Key, b.Width, b.Height = img.key, img.width, img.height
		}
		if err := domain.PrepareChapter(c); err != nil {
			return nil, err
		}
	}
	return p, nil
}

func (u *VolumeUsecase) uploadImages(ctx context.Context, images map[string]volumeImage) error {
	if len(images) == 0 {
		return ctx.Err()
	}
	group, uploadCtx := errgroup.WithContext(ctx)
	group.SetLimit(4)
	for _, img := range images {
		if uploadCtx.Err() != nil {
			break
		}
		group.Go(func() error {
			if err := uploadCtx.Err(); err != nil {
				return err
			}
			return u.images.PutImage(uploadCtx, img.key, img.mime, img.data)
		})
	}
	if err := group.Wait(); err != nil {
		return err
	}
	return context.Cause(ctx)
}
