package domain

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

var (
	ErrVolumeConflict = errors.New("volume or chapter conflict")
	ErrInvalidVolume  = errors.New("invalid volume or translation")
	ErrVolumeTooLarge = errors.New("volume too large")
	ErrVolumeFormat   = errors.New("unsupported volume format")
)

type Volume struct {
	ID              int64
	NovelID         *int64
	Title, Language string
	Source          Source
	ParserVersion   int
	Warnings        []string
}

type VolumeDirectory struct {
	ID              int64
	Title, Language string
	Chapters        []ChapterSummary
}

type Source struct {
	Name, Path, Format, Hash string
	Size                     int64
}

type BlockType string

const (
	BlockHeading   BlockType = "heading"
	BlockParagraph BlockType = "paragraph"
	BlockImage     BlockType = "image"
	BlockBreak     BlockType = "break"
)

type Block struct {
	ID     string    `json:"id"`
	Type   BlockType `json:"type"`
	Text   string    `json:"text,omitempty"`
	Key    string    `json:"key,omitempty"`
	URL    string    `json:"url,omitempty"`
	Width  int       `json:"width,omitempty"`
	Height int       `json:"height,omitempty"`
	Alt    string    `json:"alt,omitempty"`
}

func (b Block) Translatable() bool {
	return b.Type == BlockHeading || b.Type == BlockParagraph
}

type Content struct {
	Version int     `json:"version"`
	Blocks  []Block `json:"blocks"`
}
type TranslationContent struct {
	Version int               `json:"version"`
	Texts   map[string]string `json:"texts"`
}
type Translation struct {
	Translator, TargetLanguage, Title, SourceTextHash, GlossaryHash string
	Content                                                         TranslationContent
	Outdated                                                        bool
}
type TranslationStatus struct {
	Translator, TargetLanguage string
	Outdated                   bool
}
type ChapterSummary struct {
	ID                  int64
	Position, CharCount int
	Title               string
	Translations        []TranslationStatus
}
type Chapter struct {
	LegacyNovelID              string
	VolumeTitle                string
	ID, VolumeID               int64
	Position, CharCount        int
	SourceKey, Title, TextHash string
	Content                    Content
	Translations               []Translation
	PrevID, NextID             int64
}
type ParsedVolume struct {
	Chapters []Chapter
	Images   map[string][]byte
	Warnings []string
}

func digest(title string, blocks []Block) string {
	// Fixed struct field order, independent of JSONB serialization.
	b, _ := json.Marshal(struct {
		Title  string
		Blocks []Block
	}{title, blocks})
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

func PrepareChapter(c *Chapter) error {
	if c.SourceKey == "" || c.Content.Version != 1 || len(c.Content.Blocks) == 0 {
		return ErrInvalidVolume
	}
	seen := make(map[string]bool)
	var texts []Block
	c.CharCount = 0
	for _, b := range c.Content.Blocks {
		if b.ID == "" || seen[b.ID] {
			return ErrInvalidVolume
		}
		seen[b.ID] = true
		switch {
		case b.Translatable():
			if strings.TrimSpace(b.Text) == "" || b.Key != "" {
				return ErrInvalidVolume
			}
			texts = append(texts, Block{ID: b.ID, Type: b.Type, Text: b.Text})
			c.CharCount += utf8.RuneCountInString(b.Text)
		case b.Type == BlockImage:
			if b.Key == "" || b.Text != "" {
				return ErrInvalidVolume
			}
		case b.Type == BlockBreak:
			if b.Key != "" || b.Text != "" {
				return ErrInvalidVolume
			}
		default:
			return ErrInvalidVolume
		}
	}
	c.TextHash = digest(c.Title, texts)
	return nil
}

func ValidTranslator(s string) bool {
	switch s {
	case "baidu", "youdao", "gpt", "sakura":
		return true
	}
	return false
}

func ValidateTranslation(c *Chapter, t Translation) error {
	if !ValidTranslator(t.Translator) || t.TargetLanguage != "zh" || t.Content.Version != 1 || t.SourceTextHash == "" || t.Content.Texts == nil {
		return ErrInvalidVolume
	}
	if t.SourceTextHash != c.TextHash {
		return ErrVolumeConflict
	}
	n := 0
	for _, b := range c.Content.Blocks {
		if b.Translatable() {
			if strings.TrimSpace(t.Content.Texts[b.ID]) == "" {
				return ErrInvalidVolume
			}
			n++
		}
	}
	if n != len(t.Content.Texts) {
		return ErrInvalidVolume
	}
	return nil
}
