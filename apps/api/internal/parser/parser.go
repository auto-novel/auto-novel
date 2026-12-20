// Package parser extracts ordered, source-addressable blocks from uploaded books.
package parser

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"strings"

	"auto-novel/internal/domain"
)

const (
	maxBytes    = 256 << 20
	maxBlocks   = 200_000
	maxChapters = 10_000
)

func Parse(ctx context.Context, r io.ReaderAt, size int64, format string) (*domain.ParsedVolume, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if size <= 0 {
		return nil, domain.ErrInvalidVolume
	}
	v := &domain.ParsedVolume{Images: make(map[string][]byte)}
	var err error
	switch strings.ToLower(format) {
	case "txt":
		err = parseText(ctx, v, io.NewSectionReader(r, 0, size))
	case "epub":
		err = parseEPUB(ctx, v, r, size)
	default:
		return nil, domain.ErrVolumeFormat
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		if errors.Is(err, domain.ErrVolumeTooLarge) || errors.Is(err, domain.ErrVolumeFormat) {
			return nil, err
		}
		return nil, fmt.Errorf("%w: %w", domain.ErrInvalidVolume, err)
	}
	if len(v.Chapters) == 0 {
		return nil, domain.ErrInvalidVolume
	}
	return v, nil
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func readBounded(ctx context.Context, r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(contextReader{ctx, r}, limit+1))
	if int64(len(data)) > limit {
		return nil, domain.ErrVolumeTooLarge
	}
	return data, err
}

// Neither image bytes nor image ordinals participate in text IDs.
func blockID(source, kind string, index int) string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s:%d", source, kind, index)))
	return fmt.Sprintf("%x", h[:16])
}

func appendChapter(v *domain.ParsedVolume, key, title string, blocks []domain.Block) {
	for len(blocks) > 0 && blocks[0].Type == domain.BlockBreak {
		blocks = blocks[1:]
	}
	for len(blocks) > 0 && blocks[len(blocks)-1].Type == domain.BlockBreak {
		blocks = blocks[:len(blocks)-1]
	}
	if len(blocks) == 0 {
		return
	}
	if title == "" {
		for _, b := range blocks {
			if b.Type == domain.BlockHeading {
				title = strings.TrimSpace(b.Text)
				break
			}
			if b.Type == domain.BlockParagraph {
				break
			}
		}
	}
	if title == "" {
		title = fmt.Sprintf("第%d节", len(v.Chapters)+1)
	}
	v.Chapters = append(v.Chapters, domain.Chapter{SourceKey: key, Title: title, Content: domain.Content{Version: 1, Blocks: blocks[:len(blocks):len(blocks)]}})
}
