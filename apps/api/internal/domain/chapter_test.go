package domain

import (
	"errors"
	"testing"
)

func TestTranslationMatchesTextNotImage(t *testing.T) {
	c := Chapter{SourceKey: "one", Title: "序章", Content: Content{Version: 1, Blocks: []Block{{ID: "a", Type: BlockParagraph, Text: "一行"}, {ID: "b", Type: BlockImage, Key: "10"}}}}
	if err := PrepareChapter(&c); err != nil {
		t.Fatal(err)
	}
	tr := Translation{Translator: "gpt", TargetLanguage: "zh", SourceTextHash: c.TextHash, Content: TranslationContent{Version: 1, Texts: map[string]string{"a": "一行字"}}}
	c.Content.Blocks[1].Key = "42"
	if err := PrepareChapter(&c); err != nil || c.CharCount != 2 {
		t.Fatal(err, c)
	}
	if err := ValidateTranslation(&c, tr); err != nil {
		t.Fatal(err)
	}
	tr.Content.Texts["extra"] = "wrong"
	if !errors.Is(ValidateTranslation(&c, tr), ErrInvalidVolume) {
		t.Fatal("extra block accepted")
	}
	delete(tr.Content.Texts, "extra")
	c.Title = "后记"
	if err := PrepareChapter(&c); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(ValidateTranslation(&c, tr), ErrVolumeConflict) {
		t.Fatal("stale translation accepted")
	}
}
