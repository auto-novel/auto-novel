package parser

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"io/fs"
	"strings"

	"auto-novel/internal/domain"
	"golang.org/x/net/html"
)

type archive struct {
	ctx       context.Context
	files     map[string]*zip.File
	remaining int64 // Actual reads, including every expansion of a repeated SVG.
}

func safePath(name string) bool {
	return name != "." && len(name) <= 1024 && fs.ValidPath(name) && !strings.ContainsAny(name, "\\:\x00")
}

func readArchive(ctx context.Context, r io.ReaderAt, size int64) (*archive, error) {
	z, err := zip.NewReader(r, size)
	if err != nil {
		return nil, domain.ErrVolumeFormat
	}
	if len(z.File) > 4096 {
		return nil, domain.ErrVolumeTooLarge
	}
	files := make(map[string]*zip.File, len(z.File))
	remaining := uint64(maxBytes)
	for _, f := range z.File {
		name := strings.TrimSuffix(f.Name, "/")
		if !safePath(name) || f.Flags&1 != 0 || strings.EqualFold(name, "META-INF/encryption.xml") {
			return nil, fmt.Errorf("unsafe or encrypted archive entry %q", name)
		}
		if f.FileInfo().IsDir() {
			continue
		}
		if files[name] != nil || !f.Mode().IsRegular() {
			return nil, fmt.Errorf("invalid archive entry %q", name)
		}
		if f.UncompressedSize64 > remaining {
			return nil, fmt.Errorf("%s: %w", name, domain.ErrVolumeTooLarge)
		}
		remaining -= f.UncompressedSize64
		files[name] = f
	}
	return &archive{ctx: ctx, files: files, remaining: maxBytes}, nil
}

func (a *archive) read(name string) ([]byte, error) {
	f := a.files[name]
	if f == nil {
		return nil, fmt.Errorf("%s: %w", name, fs.ErrNotExist)
	}
	if f.UncompressedSize64 == 0 {
		return nil, fmt.Errorf("empty EPUB resource %q", name)
	}
	if f.UncompressedSize64 > uint64(a.remaining) {
		return nil, fmt.Errorf("%s: %w", name, domain.ErrVolumeTooLarge)
	}
	stream, err := f.Open()
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	defer stream.Close()
	data, err := readBounded(a.ctx, stream, int64(f.UncompressedSize64))
	a.remaining -= int64(len(data))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	return data, nil
}

// Bound both the uncompressed markup and potential DOM node count.
func (a *archive) readMarkup(name string) ([]byte, error) {
	if f := a.files[name]; f != nil && f.UncompressedSize64 > 8<<20 {
		return nil, fmt.Errorf("%s: %w", name, domain.ErrVolumeTooLarge)
	}
	data, err := a.read(name)
	if bytes.Count(data, []byte("<")) > 200_000 {
		return nil, fmt.Errorf("%s: %w", name, domain.ErrVolumeTooLarge)
	}
	return data, err
}

func (a *archive) readHTML(name string) (*html.Node, error) {
	data, err := a.readMarkup(name)
	if err != nil {
		return nil, err
	}
	root, err := html.Parse(contextReader{a.ctx, bytes.NewReader(data)})
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	return root, nil
}

func (a *archive) readXML(name string, target any) error {
	data, err := a.readMarkup(name)
	if err != nil {
		return err
	}
	if err := xml.NewDecoder(contextReader{a.ctx, bytes.NewReader(data)}).Decode(target); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	return nil
}
