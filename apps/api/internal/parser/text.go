package parser

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"regexp"
	"strings"
	"unicode/utf8"

	"auto-novel/internal/domain"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
)

func decodeText(data []byte) (string, error) {
	var err error
	switch {
	case bytes.HasPrefix(data, []byte{0xff, 0xfe}), bytes.HasPrefix(data, []byte{0xfe, 0xff}):
		data, err = unicode.UTF16(unicode.LittleEndian, unicode.ExpectBOM).NewDecoder().Bytes(data)
	case bytes.HasPrefix(data, []byte{0xef, 0xbb, 0xbf}):
		data = data[3:]
	case !utf8.Valid(data):
		data, err = simplifiedchinese.GB18030.NewDecoder().Bytes(data)
		if bytes.ContainsRune(data, utf8.RuneError) {
			return "", fmt.Errorf("invalid GB18030 text")
		}
	}
	if err != nil || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return "", fmt.Errorf("invalid text encoding")
	}
	s := strings.ReplaceAll(string(data), "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n"), nil
}

var headingPattern = regexp.MustCompile(`^(第[\s　]*[零〇一二三四五六七八九十百千万两兩壹贰叁0-9０-９]+[\s　]*[章节節卷話话部幕回篇集]|序章|终章|終章|序言|序幕|尾声|尾聲|后记|後記|前言|番外編?|外伝|プロローグ|エピローグ|あとがき|まえがき)([\s　:：、.．—―・「『（(【-].*)?$`)

func isHeading(s string) bool {
	s = strings.TrimSpace(s)
	return len(s) <= 320 && utf8.RuneCountInString(s) <= 80 && headingPattern.MatchString(s)
}

func parseText(ctx context.Context, v *domain.ParsedVolume, r io.Reader) error {
	data, err := readBounded(ctx, r, maxBytes)
	if err != nil {
		return err
	}
	text, err := decodeText(data)
	if err != nil {
		return err
	}
	hasTitles := false
	for line := range strings.SplitSeq(text, "\n") {
		if err := ctx.Err(); err != nil {
			return err
		}
		if isHeading(line) {
			hasTitles = true
			break
		}
	}
	const sectionSize = 10000
	var blocks []domain.Block
	var key string
	count, lineNo, total := 0, 0, 0
	for line := range strings.SplitSeq(text, "\n") {
		if err := ctx.Err(); err != nil {
			return err
		}
		lineNo++
		kind := domain.BlockParagraph
		if strings.TrimSpace(line) == "" {
			if len(blocks) == 0 || blocks[len(blocks)-1].Type == domain.BlockBreak {
				continue
			}
			kind, line = domain.BlockBreak, ""
		} else if hasTitles && isHeading(line) {
			kind = domain.BlockHeading
		}
		// Prefer whole source lines; only split an exceptionally long unheaded line.
		n := utf8.RuneCountInString(line)
		for part := 0; ; part++ {
			source := fmt.Sprintf("txt:%d", lineNo)
			if part > 0 {
				source += fmt.Sprintf(":%d", part)
			}
			if kind == domain.BlockHeading || (!hasTitles && count+n > sectionSize) {
				appendChapter(v, key, "", blocks)
				blocks, count = nil, 0
			}
			total++
			if total > maxBlocks || len(v.Chapters) >= maxChapters {
				return domain.ErrVolumeTooLarge
			}
			if len(blocks) == 0 {
				key = source
			}
			piece := line
			if !hasTitles && n > sectionSize {
				cut := 0
				for range sectionSize {
					_, w := utf8.DecodeRuneInString(line[cut:])
					cut += w
				}
				piece = line[:cut]
			}
			blocks = append(blocks, domain.Block{Type: kind, Text: piece, ID: blockID(source, "line", 0)})
			if len(piece) == len(line) {
				count += n
				break
			}
			line = line[len(piece):]
			count, n = sectionSize, n-sectionSize
		}
	}
	appendChapter(v, key, "", blocks)
	return nil
}
