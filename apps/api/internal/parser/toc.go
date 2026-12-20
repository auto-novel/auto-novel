package parser

import (
	"errors"
	"slices"
	"strings"

	"auto-novel/internal/domain"
	"golang.org/x/net/html"
)

type boundary struct {
	location
	title string
	index int
}

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}
func hasToken(value, token string) bool { return slices.Contains(strings.Fields(value), token) }

func label(n *html.Node) string {
	var b strings.Builder
	for c := range n.Descendants() {
		if c.Type == html.TextNode {
			b.WriteString(c.Data)
		}
	}
	return normalizeSpace(b.String())
}

type link struct{ href, title string }

func navigation(root *html.Node) []link {
	var nav *html.Node
	for n := range root.Descendants() {
		if n.Type != html.ElementNode || n.Data != "nav" {
			continue
		}
		kind := attr(n, "epub:type")
		if hasToken(kind, "toc") || hasToken(attr(n, "role"), "doc-toc") {
			nav = n
			break
		}
		if kind == "" && nav == nil {
			nav = n
		}
	}
	if nav == nil {
		return nil
	}
	var links []link
	for n := range nav.Descendants() {
		if n.Type == html.ElementNode && n.Data == "a" {
			links = append(links, link{attr(n, "href"), label(n)})
		}
	}
	return links
}

type navPoint struct {
	Text    string `xml:"navLabel>text"`
	Content struct {
		Src string `xml:"src,attr"`
	} `xml:"content"`
	Children []navPoint `xml:"navPoint"`
}

func ncxLinks(points []navPoint) []link {
	var links []link
	var visit func([]navPoint)
	visit = func(points []navPoint) {
		for _, p := range points {
			links = append(links, link{p.Content.Src, strings.TrimSpace(p.Text)})
			visit(p.Children)
		}
	}
	visit(points)
	return links
}

// Both TOCs use the same block indices. Ignore broken TOCs, not resource limits.
func (r *epubReader) findTOC(nav, ncx string) ([]boundary, error) {
	if nav != "" {
		root, err := r.readHTML(nav)
		if errors.Is(err, domain.ErrVolumeTooLarge) {
			return nil, err
		}
		if err == nil {
			if cuts := r.tocCuts(nav, navigation(root)); len(cuts) > 0 {
				return cuts, nil
			}
		}
	}
	if ncx != "" {
		var doc struct {
			Points []navPoint `xml:"navMap>navPoint"`
		}
		err := r.readXML(ncx, &doc)
		if errors.Is(err, domain.ErrVolumeTooLarge) {
			return nil, err
		}
		if err == nil {
			return r.tocCuts(ncx, ncxLinks(doc.Points)), nil
		}
	}
	return nil, nil
}

func (r *epubReader) tocCuts(file string, links []link) []boundary {
	var cuts []boundary
	last := -1
	for _, l := range links {
		loc, err := resolve(file, l.href)
		pos, ok := r.positions[loc]
		if err != nil || strings.TrimSpace(l.href) == "" || !ok || pos < last || pos >= len(r.blocks) {
			return nil
		}
		if pos != last {
			cuts = append(cuts, boundary{loc, l.title, pos})
			last = pos
		}
	}
	return cuts
}
