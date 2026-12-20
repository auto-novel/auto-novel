package parser

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"auto-novel/internal/domain"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
)

func parse(t *testing.T, data []byte, format string) *domain.ParsedVolume {
	t.Helper()
	v, err := Parse(t.Context(), bytes.NewReader(data), int64(len(data)), format)
	if err != nil {
		t.Fatal(err)
	}
	for i := range v.Chapters {
		if err := domain.PrepareChapter(&v.Chapters[i]); err != nil {
			t.Fatal(err)
		}
	}
	return v
}

func TestTextEncodingAndHeadings(t *testing.T) {
	s := "序章\r\n这是第一章。\n\n第２話　始まり\r　本文"
	gb, err := simplifiedchinese.GB18030.NewEncoder().String(s)
	if err != nil {
		t.Fatal(err)
	}
	utf16, err := unicode.UTF16(unicode.BigEndian, unicode.UseBOM).NewEncoder().String(s)
	if err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{s, "\ufeff" + s, gb, utf16} {
		c := parse(t, []byte(input), "txt").Chapters
		if len(c) != 2 || c[0].Title != "序章" || c[1].SourceKey != "txt:4" {
			t.Fatalf("%+v", c)
		}
		b := c[1].Content.Blocks
		if len(b) != 2 || b[0].Type != domain.BlockHeading || b[0].Text != "第２話　始まり" || b[1].Text != "　本文" {
			t.Fatalf("%+v", b)
		}
	}
}

func TestTextFallback(t *testing.T) {
	c := parse(t, []byte(strings.Repeat("書", 20001)+"\n\n末尾"), "txt").Chapters
	if len(c) != 3 || c[1].CharCount != 10000 || c[0].SourceKey == c[1].SourceKey || c[2].Content.Blocks[1].Type != domain.BlockBreak || c[2].Content.Blocks[2].Text != "末尾" {
		t.Fatal("incorrect rune or source line boundaries")
	}
}

func pack(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for name, data := range files {
		f, err := w.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func book() map[string]string {
	return map[string]string{
		"META-INF/container.xml": `<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>`,
		"book.opf": `<package><manifest>
   <item id="b" href="text/b.xhtml" media-type="application/xhtml+xml"/>
   <item id="a" href="text/a%201.xhtml" media-type="application/xhtml+xml"/>
   <item id="nav" href="nav.xhtml" properties="foo nav"/>
   <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
   </manifest><spine toc="ncx"><itemref idref="a"/><itemref idref="b"/></spine></package>`,
		"nav.xhtml":      `<nav epub:type="toc"><a href="text/a%201.xhtml#one">第一章</a><a href="text/b.xhtml#two">第二章</a><a href="text/b.xhtml#three">插图</a></nav>`,
		"text/a 1.xhtml": `<body><img src="../cover.svg" alt="封面"/><h1 id="one">第一章</h1><p></p><p><ruby>猫<rt>ねこ</rt></ruby></p><p><img src="../i.png"/></p><p>尾</p></body>`,
		"text/b.xhtml":   `<body><p>续</p><a name="two"></a><p>正文</p><svg id="three"><image xlink:href="../i.png"/></svg></body>`,
		"cover.svg":      `<svg><image href="cover.png"/></svg>`, "cover.png": "cover bytes", "i.png": "image bytes",
	}
}

func TestSpineNavAndImages(t *testing.T) {
	files := book()
	v := parse(t, pack(t, files), "epub")
	c := v.Chapters
	if len(c) != 4 || len(v.Warnings) > 0 || c[1].SourceKey != "text/a 1.xhtml#one" || c[2].Title != "第二章" {
		t.Fatalf("%+v", v)
	}
	first := c[0].Content.Blocks[0]
	if first.Alt != "封面" || string(v.Images[first.Key]) != "cover bytes" || string(v.Images[c[3].Content.Blocks[0].Key]) != "image bytes" {
		t.Fatal("lost image")
	}
	b := c[1].Content.Blocks
	if len(b) != 5 || b[0].Type != domain.BlockHeading || b[1].Text != "猫" || b[2].Type != domain.BlockImage || b[3].Text != "尾" || b[4].Text != "续" {
		t.Fatalf("%+v", b)
	}
	files["text/a 1.xhtml"] = strings.ReplaceAll(files["text/a 1.xhtml"], `<p><img src="../i.png"/></p>`, "")
	revised := parse(t, pack(t, files), "epub").Chapters[1]
	if len(revised.Content.Blocks) != len(b)-1 || revised.TextHash != c[1].TextHash {
		t.Fatal("image edits must not invalidate text IDs")
	}
}

func TestNCXAndDocumentFallback(t *testing.T) {
	files := book()
	files["text/b.xhtml"] = `<p>前<span id="note">中</span><a name="two"></a>后</p>`
	files["nav.xhtml"] = `<nav><a href="text/b.xhtml#note">中</a><a href="text/b.xhtml#bad">broken</a></nav>`
	files["toc.ncx"] = `<ncx><navMap><navPoint><navLabel><text>上</text></navLabel><content src="text/a%201.xhtml"/><navPoint><navLabel><text>下</text></navLabel><content src="text/b.xhtml#two"/></navPoint></navPoint></navMap></ncx>`
	v := parse(t, pack(t, files), "epub")
	if len(v.Chapters) != 2 || v.Chapters[1].Title != "下" || len(v.Warnings) > 0 {
		t.Fatalf("%+v", v)
	}
	paragraph := v.Chapters[1].Content.Blocks
	if len(paragraph) != 1 || paragraph[0].Text != "前中后" {
		t.Fatal("inline anchor must point to the whole paragraph")
	}
	delete(files, "toc.ncx")
	v = parse(t, pack(t, files), "epub")
	if len(v.Chapters) != 2 || v.Chapters[1].SourceKey != "text/b.xhtml" || len(v.Warnings) == 0 {
		t.Fatalf("%+v", v)
	}
	if b := v.Chapters[1].Content.Blocks; len(b) != 1 || b[0] != paragraph[0] {
		t.Fatal("document fallback changed the paragraph")
	}
}

func TestNonlinearNavAndParagraphWhitespace(t *testing.T) {
	files := book()
	files["book.opf"] = strings.Replace(files["book.opf"], `<itemref idref="b"/>`, `<itemref idref="nav" linear="no"/><itemref idref="b" linear="no"/>`, 1)
	files["nav.xhtml"] = `<nav><a href="text/b.xhtml#two">第二章</a></nav>`
	files["text/b.xhtml"] = "<p>　</p><p>　猫\t  <span id=two>です</span>。 </p>"
	v := parse(t, pack(t, files), "epub")
	if len(v.Chapters) != 2 || v.Chapters[1].Title != "第二章" || len(v.Chapters[0].Content.Blocks) != 5 {
		t.Fatalf("unexpected spine: %+v", v.Chapters)
	}
	if b := v.Chapters[1].Content.Blocks; len(b) != 1 || b[0].Text != "　猫 です。" {
		t.Fatal(b)
	}
}

func TestUnusedArchiveEntryIsNotRead(t *testing.T) {
	files := book()
	files["font.ttf"] = "unused-font-data"
	data := pack(t, files)
	// Corrupt the stored bytes, leaving the ZIP index and checksum intact.
	data[bytes.Index(data, []byte(files["font.ttf"]))] ^= 1
	parse(t, data, "epub")
	data[bytes.Index(data, []byte(files["i.png"]))] ^= 1
	if _, err := Parse(t.Context(), bytes.NewReader(data), int64(len(data)), "epub"); !errors.Is(err, zip.ErrChecksum) {
		t.Fatal(err)
	}
}

func TestUnsafeAndUnsupportedEPUB(t *testing.T) {
	if _, err := Parse(t.Context(), strings.NewReader("bad"), 3, "epub"); !errors.Is(err, domain.ErrVolumeFormat) || errors.Is(err, domain.ErrInvalidVolume) {
		t.Fatalf("non-ZIP EPUB: %v", err)
	}
	for name, value := range map[string]string{
		"../escape": "", "META-INF/encryption.xml": "", "cover.svg": "<svg><path/></svg>",
		"i.png": "", "text/b.xhtml": `<img src="https://example.org/a.png"/>`, "text/a 1.xhtml": `<img src="%2e%2e/%2e%2e/i.png"/>`,
	} {
		files := book()
		files[name] = value
		data := pack(t, files)
		if _, err := Parse(t.Context(), bytes.NewReader(data), int64(len(data)), "epub"); !errors.Is(err, domain.ErrInvalidVolume) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestLimitsAndCancellation(t *testing.T) {
	markup := book()
	markup["text/b.xhtml"] = strings.Repeat("<br>", 200_001)
	tooMany := pack(t, markup)
	if _, err := Parse(t.Context(), bytes.NewReader(tooMany), int64(len(tooMany)), "epub"); !errors.Is(err, domain.ErrVolumeTooLarge) {
		t.Fatal(err)
	}
	titles := strings.Repeat("第一章\n", maxChapters+1)
	if _, err := Parse(t.Context(), strings.NewReader(titles), int64(len(titles)), "txt"); !errors.Is(err, domain.ErrVolumeTooLarge) {
		t.Fatal(err)
	}
	files := map[string]string{}
	for i := range 4097 {
		files[fmt.Sprint(i)] = ""
	}
	data := pack(t, files)
	if _, err := Parse(t.Context(), bytes.NewReader(data), int64(len(data)), "epub"); !errors.Is(err, domain.ErrVolumeTooLarge) {
		t.Fatal(err)
	}
	if _, err := readBounded(t.Context(), strings.NewReader("1234"), 3); !errors.Is(err, domain.ErrVolumeTooLarge) {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Parse(ctx, nil, 1, "epub"); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
