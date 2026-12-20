package parser

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"path"
	"strings"
	"unicode/utf8"

	"auto-novel/internal/domain"
)

type epubReader struct {
	*archive
	volume    *domain.ParsedVolume
	positions map[location]int
	blocks    []domain.Block
}

var escapeFile = strings.NewReplacer("%", "%25", "#", "%23")

type location struct{ file, anchor string }

func (l location) key() string {
	key := escapeFile.Replace(l.file)
	if l.anchor != "" {
		key += "#" + l.anchor
	}
	return key
}

// Decode before cleaning: a percent-escaped '..' must not escape the archive.
func resolve(base, href string) (location, error) {
	u, err := url.Parse(strings.TrimSpace(href))
	if err != nil || u.IsAbs() || u.Host != "" || u.User != nil || strings.HasPrefix(u.Path, "/") || strings.ContainsAny(u.Path, "\\:\x00") || strings.ContainsRune(u.Fragment, 0) || !utf8.ValidString(u.Fragment) {
		return location{}, fmt.Errorf("unsafe EPUB link %q", href)
	}
	file := base
	if u.Path != "" {
		file = path.Join(path.Dir(base), u.Path)
	}
	if !safePath(file) {
		return location{}, fmt.Errorf("invalid EPUB path %q", href)
	}
	return location{file, u.Fragment}, nil
}

type item struct {
	ID         string `xml:"id,attr"`
	Href       string `xml:"href,attr"`
	Media      string `xml:"media-type,attr"`
	Properties string `xml:"properties,attr"`
	file       string
}
type packageDoc struct {
	Manifest []item `xml:"manifest>item"`
	Spine    struct {
		TOC  string `xml:"toc,attr"`
		Refs []struct {
			ID     string `xml:"idref,attr"`
			Linear string `xml:"linear,attr"`
		} `xml:"itemref"`
	} `xml:"spine"`
}

func parseEPUB(ctx context.Context, v *domain.ParsedVolume, r io.ReaderAt, size int64) error {
	files, err := readArchive(ctx, r, size)
	if err != nil {
		return err
	}
	book := epubReader{archive: files, volume: v, positions: make(map[location]int)}
	return book.parse()
}

func (r *epubReader) parse() error {
	var container struct {
		Root []struct {
			Path string `xml:"full-path,attr"`
		} `xml:"rootfiles>rootfile"`
	}
	if err := r.readXML("META-INF/container.xml", &container); err != nil {
		return err
	}
	if len(container.Root) == 0 {
		return fmt.Errorf("missing rootfile")
	}
	opf := container.Root[0].Path
	if !safePath(opf) {
		return fmt.Errorf("invalid package path")
	}
	var pkg packageDoc
	if err := r.readXML(opf, &pkg); err != nil {
		return err
	}
	manifest := map[string]item{}
	var nav, ncx string
	for _, it := range pkg.Manifest {
		if it.ID == "" || it.Href == "" || manifest[it.ID].ID != "" {
			return fmt.Errorf("invalid manifest item %q", it.ID)
		}
		loc, err := resolve(opf, it.Href)
		if err != nil {
			return err
		}
		it.file = loc.file
		manifest[it.ID] = it
		if hasToken(it.Properties, "nav") {
			nav = it.file
		}
		if pkg.Spine.TOC == it.ID || (it.Media == "application/x-dtbncx+xml" && ncx == "") {
			ncx = it.file
		}
	}
	var docs []boundary
	for _, ref := range pkg.Spine.Refs {
		if err := r.ctx.Err(); err != nil {
			return err
		}
		it, ok := manifest[ref.ID]
		if !ok {
			return fmt.Errorf("missing spine document %q", ref.ID)
		}
		if ref.Linear == "no" && it.file == nav {
			continue
		}
		start := location{file: it.file}
		if _, seen := r.positions[start]; seen {
			return fmt.Errorf("repeated spine document %q", it.ID)
		}
		index := len(r.blocks)
		r.positions[start] = index
		doc := document{epubReader: r, item: it}
		title, err := doc.extract()
		if err != nil {
			return fmt.Errorf("%s: %w", it.file, err)
		}
		if len(r.blocks) > maxBlocks || len(r.positions) > maxBlocks {
			return domain.ErrVolumeTooLarge
		}
		if len(r.blocks) > index {
			docs = append(docs, boundary{start, title, index})
		}
	}
	if len(docs) == 0 {
		return fmt.Errorf("empty spine")
	}
	cuts, err := r.findTOC(nav, ncx)
	if err != nil {
		return err
	}
	if len(cuts) == 0 {
		r.volume.Warnings = append(r.volume.Warnings, "EPUB 目录缺失或无效，已按阅读顺序逐文件分章")
		cuts = docs
	} else if cuts[0].index > 0 {
		cuts = append([]boundary{docs[0]}, cuts...)
	}
	if len(cuts) > maxChapters {
		return domain.ErrVolumeTooLarge
	}
	for i, b := range cuts {
		end := len(r.blocks)
		if i+1 < len(cuts) {
			end = cuts[i+1].index
		}
		appendChapter(r.volume, b.key(), b.title, r.blocks[b.index:end])
	}
	return nil
}
