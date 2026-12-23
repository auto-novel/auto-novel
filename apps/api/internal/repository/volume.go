package repository

import (
	"context"
	"database/sql"
	"encoding/json"

	"auto-novel/.gen/main/public/model"
	"auto-novel/.gen/main/public/table"
	"auto-novel/internal/domain"

	. "github.com/go-jet/jet/v2/postgres"
)

type VolumeRepository interface {
	ListByLegacyNovel(ctx context.Context, legacyNovelID string) ([]domain.VolumeDirectory, error)
	Get(ctx context.Context, id int64) (*domain.Volume, error)
	Chapter(ctx context.Context, id int64, translators []string, language string) (*domain.Chapter, error)

	// These operations require the caller's transaction context.
	SaveVolume(ctx context.Context, v *domain.Volume) error
	LinkLegacyNovel(ctx context.Context, volumeID int64, legacyNovelID string) error
	ReplaceContent(ctx context.Context, id int64, chapters []domain.Chapter) error
	LockChapter(ctx context.Context, id int64) (*domain.Chapter, error)
	SaveTranslation(ctx context.Context, id int64, translation domain.Translation) error
}

type volumeRepository struct{ db *sql.DB }

func NewVolumeRepository(db *sql.DB) VolumeRepository { return &volumeRepository{db: db} }

func (r *volumeRepository) SaveVolume(ctx context.Context, v *domain.Volume) error {
	db, err := requireTransaction(ctx, r.db)
	if err != nil {
		return err
	}
	warnings := v.Warnings
	if warnings == nil {
		warnings = []string{}
	}
	data, err := json.Marshal(warnings)
	if err != nil {
		return err
	}
	w := table.WenkuVolume
	if v.ID == 0 {
		stmt := w.INSERT(w.NovelID, w.Title, w.Language, w.SourceName, w.SourcePath, w.SourceFormat, w.SourceHash, w.SourceSize, w.ParserVersion, w.Warnings).
			VALUES(v.NovelID, v.Title, v.Language, v.Source.Name, v.Source.Path, v.Source.Format, v.Source.Hash, v.Source.Size, v.ParserVersion, string(data)).RETURNING(w.ID)
		var row model.WenkuVolume
		err = stmt.QueryContext(ctx, db, &row)
		v.ID = row.ID
	} else {
		stmt := w.UPDATE(w.ParserVersion, w.Warnings, w.UpdatedAt).SET(v.ParserVersion, string(data), CURRENT_TIMESTAMP()).WHERE(w.ID.EQ(Int64(v.ID)))
		err = requireAffectedRow(stmt.ExecContext(ctx, db))
	}
	return storageError(err, "volume.SaveVolume")
}

func (r *volumeRepository) LinkLegacyNovel(ctx context.Context, volumeID int64, legacyNovelID string) error {
	db, err := requireTransaction(ctx, r.db)
	if err != nil {
		return err
	}
	w := table.WenkuLegacyVolume
	_, err = w.INSERT(w.VolumeID, w.LegacyNovelID).VALUES(volumeID, legacyNovelID).ExecContext(ctx, db)
	return storageError(err, "volume.LinkLegacyNovel")
}

func (r *volumeRepository) Get(ctx context.Context, id int64) (*domain.Volume, error) {
	w := table.WenkuVolume
	stmt := SELECT(w.AllColumns).FROM(w).WHERE(w.ID.EQ(Int64(id)))
	var row model.WenkuVolume
	if err := stmt.QueryContext(ctx, executor(ctx, r.db), &row); err != nil {
		return nil, storageError(err, "volume.Get")
	}
	v := domain.Volume{
		ID: row.ID, NovelID: row.NovelID,
		Title: row.Title, Language: row.Language,
		ParserVersion: int(row.ParserVersion),
		Source: domain.Source{
			Name: row.SourceName, Path: row.SourcePath, Format: row.SourceFormat,
			Hash: row.SourceHash, Size: row.SourceSize,
		},
	}
	if err := json.Unmarshal([]byte(row.Warnings), &v.Warnings); err != nil {
		return nil, err
	}
	return &v, nil
}
