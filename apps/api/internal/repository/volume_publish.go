package repository

import (
	"context"
	"encoding/json"
	"slices"

	"auto-novel/.gen/main/public/table"
	"auto-novel/internal/domain"

	. "github.com/go-jet/jet/v2/postgres"
)

func (r *volumeRepository) ReplaceContent(ctx context.Context, id int64, chapters []domain.Chapter) error {
	db, err := requireTransaction(ctx, r.db)
	if err != nil {
		return err
	}
	const batchSize = 256
	// Free all positions before restoring source keys, including reordered chapters.
	c := table.WenkuChapter
	archive := c.UPDATE(c.ArchivedAt, c.UpdatedAt).SET(CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()).
		WHERE(c.VolumeID.EQ(Int64(id)).AND(c.ArchivedAt.IS_NULL()))
	if _, err := archive.ExecContext(ctx, db); err != nil {
		return storageError(err, "volume.ReplaceContent.archive")
	}
	for batch := range slices.Chunk(chapters, batchSize) {
		stmt := c.INSERT(c.VolumeID, c.SourceKey, c.Position, c.Title, c.Content, c.TextHash, c.CharCount)
		for _, chapter := range batch {
			data, err := json.Marshal(chapter.Content)
			if err != nil {
				return err
			}
			stmt.VALUES(id, chapter.SourceKey, chapter.Position, chapter.Title, string(data), chapter.TextHash, chapter.CharCount)
		}
		_, err := stmt.ON_CONFLICT(c.VolumeID, c.SourceKey).DO_UPDATE(SET(
			c.Position.SET(c.EXCLUDED.Position), c.Title.SET(c.EXCLUDED.Title), c.Content.SET(c.EXCLUDED.Content),
			c.TextHash.SET(c.EXCLUDED.TextHash), c.CharCount.SET(c.EXCLUDED.CharCount),
			c.ArchivedAt.SET(c.EXCLUDED.ArchivedAt), c.UpdatedAt.SET(CURRENT_TIMESTAMP()),
		)).ExecContext(ctx, db)
		if err != nil {
			return storageError(err, "volume.ReplaceContent.chapters")
		}
	}
	return nil
}
