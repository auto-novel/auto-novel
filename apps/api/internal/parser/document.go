package parser

import (
	"fmt"
	"path"
	"strings"

	"auto-novel/internal/domain"
	"golang.org/x/net/html"
)

type document struct {
	*epubReader
	item    item
	text    strings.Builder
	heading bool
	ordinal map[domain.BlockType]int
}

func (d *document) extract() (string, error) {
	d.ordinal = make(map[domain.BlockType]int)
	switch d.item.Media {
	case "application/xhtml+xml", "text/html", "":
	default:
		if strings.HasPrefix(d.item.Media, "image/") {
			return "", d.image(d.item.file, "", d.item.Media)
		}
		return "", fmt.Errorf("unsupported spine type %q", d.item.Media)
	}
	root, err := d.readHTML(d.item.file)
	if err != nil {
		return "", err
	}
	var title string
	for n := range root.Descendants() {
		if n.Type != html.ElementNode {
			continue
		}
		switch n.Data {
		case "title":
			title = label(n)
		case "body":
			return title, d.walk(n)
		}
	}
	return "", fmt.Errorf("missing body")
}

func (d *document) emit(b domain.Block) {
	d.ordinal[b.Type]++
	b.ID = blockID(d.item.file, string(b.Type), d.ordinal[b.Type])
	d.blocks = append(d.blocks, b)
}

// HTML collapses ASCII whitespace, not ideographic indentation or NBSP.
func normalizeSpace(s string) string {
	return strings.Join(strings.FieldsFunc(s, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '\f'
	}), " ")
}

func (d *document) flush() {
	text := normalizeSpace(d.text.String())
	d.text.Reset()
	if strings.TrimSpace(text) == "" {
		return
	}
	b := domain.Block{Text: text, Type: domain.BlockParagraph}
	if d.heading {
		b.Type = domain.BlockHeading
	}
	d.emit(b)
}

func (d *document) mark(id string) {
	if id == "" {
		return
	}
	loc := location{d.item.file, id}
	// An inline anchor points to the start of the pending paragraph.
	if _, seen := d.positions[loc]; !seen {
		d.positions[loc] = len(d.blocks)
	}
}

func (d *document) walk(n *html.Node) error {
	if len(d.blocks) > maxBlocks || len(d.positions) > maxBlocks {
		return domain.ErrVolumeTooLarge
	}
	if err := d.ctx.Err(); err != nil {
		return err
	}
	if n.Type == html.TextNode {
		d.text.WriteString(n.Data)
		return nil
	}
	if n.Type != html.ElementNode {
		return nil
	}
	switch n.Data {
	case "script", "style", "template", "rt", "rp":
		return nil
	case "br", "hr", "img", "object", "svg":
		d.flush()
	case "h1", "h2", "h3", "h4", "h5", "h6", "body", "section", "aside", "article", "header", "footer", "nav", "div", "p", "li", "dt", "dd", "blockquote", "pre", "td", "th", "figure", "figcaption":
		d.flush()
		heading := d.heading
		d.heading = len(n.Data) == 2 && n.Data[0] == 'h' && n.Data[1] >= '1' && n.Data[1] <= '6'
		defer func() { d.flush(); d.heading = heading }()
	}
	d.mark(attr(n, "id"))
	switch n.Data {
	case "a":
		d.mark(attr(n, "name"))
	case "br", "hr":
		d.emit(domain.Block{Type: domain.BlockBreak})
		return nil
	case "img", "object":
		src := attr(n, "src")
		if n.Data == "object" {
			src = attr(n, "data")
		}
		file, err := imagePath(d.item.file, src)
		if err != nil {
			return err
		}
		return d.image(file, attr(n, "alt"), attr(n, "type"))
	case "svg":
		return d.svg(n, d.item.file, attr(n, "aria-label"))
	case "iframe", "embed", "canvas", "video", "source", "image":
		return fmt.Errorf("unsupported embedded element %s", n.Data)
	}
	for c := range n.ChildNodes() {
		if err := d.walk(c); err != nil {
			return err
		}
	}
	return nil
}

func imagePath(base, src string) (string, error) {
	loc, err := resolve(base, src)
	if err != nil {
		return "", err
	}
	if loc.file == base {
		return "", fmt.Errorf("missing or self-referencing image source")
	}
	return loc.file, nil
}

func (d *document) bitmap(file, alt string) error {
	// A single SVG title can be shared by thousands of image blocks. Keep
	// that expansion bounded when the chapter is later serialized to JSON.
	if len(alt) > 1024 {
		return domain.ErrVolumeTooLarge
	}
	if _, ok := d.volume.Images[file]; !ok {
		if strings.EqualFold(path.Ext(file), ".svg") {
			return fmt.Errorf("unsupported nested SVG %q", file)
		}
		data, err := d.read(file)
		if err != nil {
			return err
		}
		d.volume.Images[file] = data
	}
	d.emit(domain.Block{Type: domain.BlockImage, Key: file, Alt: alt})
	return nil
}

func (d *document) image(file, alt, media string) error {
	if media != "image/svg+xml" && !strings.EqualFold(path.Ext(file), ".svg") {
		return d.bitmap(file, alt)
	}
	root, err := d.readHTML(file)
	if err != nil {
		return err
	}
	for n := range root.Descendants() {
		if n.Type == html.ElementNode && n.Data == "svg" {
			return d.svg(n, file, alt)
		}
	}
	return fmt.Errorf("missing SVG %q", file)
}

// Only accept wrappers for raster images. Flattening actual vector drawings
// would silently discard content; no SVG or external URI is passed downstream.
func (d *document) svg(root *html.Node, base, alt string) error {
	start := len(d.blocks)
	for n := range root.Descendants() {
		if len(d.blocks) > maxBlocks || len(d.positions) > maxBlocks {
			return domain.ErrVolumeTooLarge
		}
		if n.Type != html.ElementNode {
			continue
		}
		if base == d.item.file {
			d.mark(attr(n, "id"))
		}
		switch n.Data {
		case "title":
			if alt == "" {
				alt = label(n)
			}
		case "desc", "g", "a", "metadata":
		case "image":
			src := attr(n, "href") // html normalizes xlink:href to the local name.
			file, err := imagePath(base, src)
			if err != nil {
				return err
			}
			if err := d.bitmap(file, alt); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unsupported SVG element %s", n.Data)
		}
	}
	if len(d.blocks) == start {
		return fmt.Errorf("SVG without bitmap")
	}
	return nil
}
