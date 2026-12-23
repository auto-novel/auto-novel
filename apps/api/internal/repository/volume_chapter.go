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
	LegacyNovelID  string
	VolumeTitle    string
	PrevID, NextID int64
	Translations   []model.WenkuChapterTranslation
}

func (row chapterRow) chapter() (*domain.Chapter, error) {
	c := domain.Chapter{
		LegacyNovelID: row.LegacyNovelID, VolumeTitle: row.VolumeTitle,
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

func (r *volumeRepository) ListByLegacyNovel(ctx context.Context, legacyNovelID string) ([]domain.VolumeDirectory, error) {
	w, l := table.WenkuVolume, table.WenkuLegacyVolume
	c, t := table.WenkuChapter, table.WenkuChapterTranslation
	// Fetch both levels without loading chapter or translation JSON.
	stmt := SELECT(w.ID, w.Title, w.Language, c.ID, c.Position, c.Title, c.CharCount, c.TextHash,
		t.ChapterID, t.Translator, t.TargetLanguage, t.SourceTextHash).
		FROM(w.INNER_JOIN(l, l.VolumeID.EQ(w.ID)).
			INNER_JOIN(c, c.VolumeID.EQ(w.ID).AND(c.ArchivedAt.IS_NULL())).
			LEFT_JOIN(t, t.ChapterID.EQ(c.ID))).
		WHERE(l.LegacyNovelID.EQ(String(legacyNovelID))).
		ORDER_BY(w.Position.ASC().NULLS_LAST(), w.ID.ASC(), c.Position.ASC(), t.Translator.ASC(), t.TargetLanguage.ASC())
	var rows []struct {
		model.WenkuVolume
		Chapters []chapterRow
	}
	if err := stmt.QueryContext(ctx, executor(ctx, r.db), &rows); err != nil {
		return nil, storageError(err, "volume.ListByLegacyNovel")
	}
	volumes := make([]domain.VolumeDirectory, len(rows))
	for i, row := range rows {
		volumes[i] = domain.VolumeDirectory{
			ID: row.ID, Title: row.Title, Language: row.Language,
			Chapters: chapterSummaries(row.Chapters),
		}
	}
	return volumes, nil
}

func chapterSummaries(rows []chapterRow) []domain.ChapterSummary {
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
	return chapters
}

func (r *volumeRepository) Chapter(ctx context.Context, id int64, translators []string, language string) (*domain.Chapter, error) {
	c, t := table.WenkuChapter, table.WenkuChapterTranslation
	other := c.AS("neighbor")
	active := other.VolumeID.EQ(c.VolumeID).AND(other.ArchivedAt.IS_NULL())
	prev := SELECT(other.ID).FROM(other).WHERE(active.AND(other.Position.LT(c.Position))).ORDER_BY(other.Position.DESC()).LIMIT(1)
	next := SELECT(other.ID).FROM(other).WHERE(active.AND(other.Position.GT(c.Position))).ORDER_BY(other.Position.ASC()).LIMIT(1)
	prevID, nextID := IntExp(prev).AS("chapter_row.prev_id"), IntExp(next).AS("chapter_row.next_id")
	w, l := table.WenkuVolume, table.WenkuLegacyVolume
	from := c.INNER_JOIN(w, c.VolumeID.EQ(w.ID)).INNER_JOIN(l, l.VolumeID.EQ(w.ID))
	columns := ProjectionList{c.AllColumns, prevID, nextID, w.Title.AS("chapter_row.volume_title"), l.LegacyNovelID.AS("chapter_row.legacy_novel_id")}
	stmt := SELECT(columns).FROM(from)
	if len(translators) > 0 {
		names := make([]Expression, len(translators))
		for i, name := range translators {
			names[i] = String(name)
		}
		match := t.ChapterID.EQ(c.ID).AND(t.TargetLanguage.EQ(String(language))).AND(t.Translator.IN(names...))
		stmt = SELECT(columns, t.AllColumns).
			FROM(from.LEFT_JOIN(t, match)).ORDER_BY(t.Translator.ASC())
	}
	var row chapterRow
	if err := stmt.WHERE(c.ID.EQ(Int64(id)).AND(c.ArchivedAt.IS_NULL())).QueryContext(ctx, executor(ctx, r.db), &row); err != nil {
		return nil, storageError(err, "volume.Chapter")
	}
	return row.chapter()
}

func (r *volumeRepository) LockChapter(ctx context.Context, id int64) (*domain.Chapter, error) {
	db, err := requireTransaction(ctx, r.db)
	if err != nil {
		return nil, err
	}
	c := table.WenkuChapter
	stmt := SELECT(c.ID, c.Title, c.TextHash, c.Content).FROM(c).WHERE(c.ID.EQ(Int64(id)).AND(c.ArchivedAt.IS_NULL())).FOR(UPDATE())
	var row chapterRow
	if err := stmt.QueryContext(ctx, db, &row); err != nil {
		return nil, storageError(err, "volume.LockChapter")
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
