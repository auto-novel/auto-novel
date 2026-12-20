package repository

import (
	"context"
	"encoding/json"

	"auto-novel/.gen/main/public/model"
	"auto-novel/.gen/main/public/table"
	"auto-novel/internal/domain"

	. "github.com/go-jet/jet/v2/postgres"
)

type chapterRow struct {
	model.WenkuChapter
	PrevID, NextID int64
	Translations   []model.WenkuChapterTranslation
}

func (row chapterRow) chapter() (*domain.Chapter, error) {
	c := domain.Chapter{
		ID: row.ID, VolumeID: row.VolumeID, Position: int(row.Position), SourceKey: row.SourceKey,
		Title: row.Title, CharCount: int(row.CharCount), TextHash: row.TextHash,
		PrevID: row.PrevID, NextID: row.NextID,
	}
	if err := json.Unmarshal([]byte(row.Content), &c.Content); err != nil {
		return nil, err
	}
	for _, t := range row.Translations {
		translation := domain.Translation{
			Translator: t.Translator, TargetLanguage: t.TargetLanguage, Title: t.Title,
			SourceTextHash: t.SourceTextHash, GlossaryHash: t.GlossaryHash, Outdated: t.SourceTextHash != c.TextHash,
		}
		if err := json.Unmarshal([]byte(t.Content), &translation.Content); err != nil {
			return nil, err
		}
		c.Translations = append(c.Translations, translation)
	}
	return &c, nil
}

func (r *volumeRepository) List(ctx context.Context, id int64) ([]domain.ChapterSummary, error) {
	c, t := table.WenkuChapter, table.WenkuChapterTranslation
	db := executor(ctx, r.db)
	// Keep both chapter and translation JSON out of the table of contents.
	stmt := SELECT(c.ID, c.Position, c.Title, c.CharCount, c.TextHash,
		t.ChapterID, t.Translator, t.TargetLanguage, t.SourceTextHash).
		FROM(c.LEFT_JOIN(t, t.ChapterID.EQ(c.ID))).
		WHERE(c.VolumeID.EQ(Int64(id)).AND(c.ArchivedAt.IS_NULL())).
		ORDER_BY(c.Position.ASC(), t.Translator.ASC(), t.TargetLanguage.ASC())
	var rows []chapterRow
	if err := stmt.QueryContext(ctx, db, &rows); err != nil {
		return nil, storageError(err, "volume.List")
	}
	// Volumes and their non-empty chapter list are always committed together.
	if len(rows) == 0 {
		return nil, ErrNotFound
	}
	chapters := make([]domain.ChapterSummary, len(rows))
	for i, row := range rows {
		chapter := domain.ChapterSummary{ID: row.ID, Position: int(row.Position), Title: row.Title, CharCount: int(row.CharCount)}
		for _, t := range row.Translations {
			chapter.Translations = append(chapter.Translations, domain.TranslationStatus{
				Translator: t.Translator, TargetLanguage: t.TargetLanguage, Outdated: t.SourceTextHash != row.TextHash,
			})
		}
		chapters[i] = chapter
	}
	return chapters, nil
}

func (r *volumeRepository) Chapter(ctx context.Context, id int64, translators []string, language string) (*domain.Chapter, error) {
	c, t := table.WenkuChapter, table.WenkuChapterTranslation
	other := c.AS("neighbor")
	active := other.VolumeID.EQ(c.VolumeID).AND(other.ArchivedAt.IS_NULL())
	prev := SELECT(other.ID).FROM(other).WHERE(active.AND(other.Position.LT(c.Position))).ORDER_BY(other.Position.DESC()).LIMIT(1)
	next := SELECT(other.ID).FROM(other).WHERE(active.AND(other.Position.GT(c.Position))).ORDER_BY(other.Position.ASC()).LIMIT(1)
	prevID, nextID := IntExp(prev).AS("chapter_row.prev_id"), IntExp(next).AS("chapter_row.next_id")
	stmt := SELECT(c.AllColumns, prevID, nextID).FROM(c)
	if len(translators) > 0 {
		names := make([]Expression, len(translators))
		for i, name := range translators {
			names[i] = String(name)
		}
		match := t.ChapterID.EQ(c.ID).AND(t.TargetLanguage.EQ(String(language))).AND(t.Translator.IN(names...))
		stmt = SELECT(c.AllColumns, prevID, nextID, t.AllColumns).
			FROM(c.LEFT_JOIN(t, match)).ORDER_BY(t.Translator.ASC())
	}
	var row chapterRow
	if err := stmt.WHERE(c.ID.EQ(Int64(id)).AND(c.ArchivedAt.IS_NULL())).QueryContext(ctx, executor(ctx, r.db), &row); err != nil {
		return nil, storageError(err, "volume.Chapter")
	}
	return row.chapter()
}

func (r *volumeRepository) TranslationSource(ctx context.Context, id int64) (*domain.Chapter, error) {
	return r.translationSource(ctx, id, false)
}

func (r *volumeRepository) LockChapter(ctx context.Context, id int64) (*domain.Chapter, error) {
	return r.translationSource(ctx, id, true)
}

func (r *volumeRepository) translationSource(ctx context.Context, id int64, lock bool) (*domain.Chapter, error) {
	c := table.WenkuChapter
	stmt := SELECT(c.ID, c.Title, c.TextHash, c.Content).FROM(c).WHERE(c.ID.EQ(Int64(id)).AND(c.ArchivedAt.IS_NULL()))
	if lock {
		if _, err := requireTransaction(ctx, r.db); err != nil {
			return nil, err
		}
		stmt = stmt.FOR(UPDATE())
	}
	var row chapterRow
	if err := stmt.QueryContext(ctx, executor(ctx, r.db), &row); err != nil {
		return nil, storageError(err, "volume.TranslationSource")
	}
	return row.chapter()
}

func (r *volumeRepository) SaveTranslation(ctx context.Context, id int64, translation domain.Translation) error {
	db, err := requireTransaction(ctx, r.db)
	if err != nil {
		return err
	}
	t := table.WenkuChapterTranslation
	data, err := json.Marshal(translation.Content)
	if err != nil {
		return err
	}
	insert := t.INSERT(t.ChapterID, t.Translator, t.TargetLanguage, t.Title, t.Content, t.SourceTextHash, t.GlossaryHash).
		VALUES(id, translation.Translator, translation.TargetLanguage, translation.Title, string(data), translation.SourceTextHash, translation.GlossaryHash).
		ON_CONFLICT(t.ChapterID, t.Translator, t.TargetLanguage)
	_, err = insert.DO_UPDATE(SET(
		t.Title.SET(t.EXCLUDED.Title), t.Content.SET(t.EXCLUDED.Content),
		t.SourceTextHash.SET(t.EXCLUDED.SourceTextHash), t.GlossaryHash.SET(t.EXCLUDED.GlossaryHash),
		t.UpdatedAt.SET(CURRENT_TIMESTAMP()),
	)).ExecContext(ctx, db)
	return storageError(err, "volume.SaveTranslation")
}
