package repository

import (
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"auto-novel/internal/domain"
)

type SourceStore struct{ root string }

func NewSourceStore(root string) (*SourceStore, error) {
	if root == "" {
		return nil, fmt.Errorf("VOLUME_STORAGE_PATH is required")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	return &SourceStore{root}, nil
}

func (s *SourceStore) Save(name string, r io.Reader) (src domain.Source, err error) {
	format := strings.TrimPrefix(strings.ToLower(filepath.Ext(name)), ".")
	if format != "epub" && format != "txt" {
		return src, domain.ErrVolumeFormat
	}
	// The stem also names the volume's R2 prefix, which can outlive this file.
	rel := "volume-" + rand.Text() + "." + format
	f, err := os.OpenFile(filepath.Join(s.root, rel), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return src, err
	}
	defer func() {
		if err != nil {
			_ = f.Close()
			_ = os.Remove(f.Name())
		}
	}()
	const limit = 40 << 20
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(r, limit+1))
	if err != nil {
		return src, err
	}
	if n > limit {
		return src, domain.ErrVolumeTooLarge
	}
	if n == 0 {
		return src, domain.ErrInvalidVolume
	}
	if err = f.Sync(); err != nil {
		return src, err
	}
	if err = f.Close(); err != nil {
		return src, err
	}
	return domain.Source{Name: filepath.Base(name), Path: rel, Hash: fmt.Sprintf("%x", h.Sum(nil)), Format: format, Size: n}, nil
}

func (s *SourceStore) Open(src domain.Source) (*os.File, error) {
	return os.OpenInRoot(s.root, src.Path)
}

// Discard is only called with a freshly saved, unregistered source.
func (s *SourceStore) Discard(src domain.Source) error {
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return err
	}
	defer root.Close()
	return root.Remove(src.Path)
}
