package handler

import (
	"context"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"strconv"

	"auto-novel/internal/domain"
	"auto-novel/internal/httpx"
	"auto-novel/internal/usecase"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/render"
)

type volumeUsecase interface {
	ListByNovel(ctx context.Context, novelID string) ([]domain.VolumeDirectory, error)
	Upload(ctx context.Context, input usecase.UploadVolumeInput, r io.Reader) (*usecase.PublishedVolume, error)
	Reparse(ctx context.Context, id int64) (*usecase.PublishedVolume, error)
	Chapter(ctx context.Context, id int64, translators []string, language string) (*domain.Chapter, error)
	Translate(ctx context.Context, id int64, t domain.Translation) error
}

type volumeHandler struct {
	uc volumeUsecase
}

func NewVolumeHandler(uc volumeUsecase) *volumeHandler {
	return &volumeHandler{uc: uc}
}

func (h *volumeHandler) RegisterRoutes(r chi.Router) {
	r.Get("/novel/{novelId}", httpx.EH(h.getNovel))
	r.Post("/volume", httpx.EH(h.upload))
	r.Get("/chapter/{id}", httpx.EH(h.getChapter))
	r.Put("/chapter/{id}/translation/{translator}", httpx.EH(h.translate))
}

func (h *volumeHandler) RegisterAdminRoutes(r chi.Router) {
	r.Post("/volume/{id}/reparse", httpx.EH(h.reparse))
}

func decimalID(id int64) string { return strconv.FormatInt(id, 10) }

func (h *volumeHandler) upload(w http.ResponseWriter, r *http.Request) error {
	const maxFileSize = 40 << 20
	// Allow multipart headers and form fields in addition to the file itself.
	r.Body = http.MaxBytesReader(w, r.Body, maxFileSize+(1<<20))
	if err := r.ParseMultipartForm(1 << 20); err != nil {
		var tooLarge *http.MaxBytesError
		switch {
		case errors.As(err, &tooLarge), errors.Is(err, multipart.ErrMessageTooLarge):
			return httpx.NewHttpError(http.StatusRequestEntityTooLarge, "卷文件过大")
		case errors.Is(err, http.ErrNotMultipart):
			return httpx.NewHttpError(http.StatusUnsupportedMediaType, "请使用 multipart/form-data 上传")
		default:
			return httpx.BadRequest("上传表单无效")
		}
	}
	defer r.MultipartForm.RemoveAll()
	files := r.MultipartForm.File["file"]
	if len(files) != 1 || files[0].Size == 0 {
		return httpx.BadRequest("请上传一个非空卷文件")
	}
	if files[0].Size > maxFileSize {
		return httpx.NewHttpError(http.StatusRequestEntityTooLarge, "卷文件过大")
	}
	file, err := files[0].Open()
	if err != nil {
		return err
	}
	defer file.Close()
	v, err := h.uc.Upload(r.Context(), usecase.UploadVolumeInput{
		Filename: files[0].Filename,
		Title:    r.PostForm.Get("title"),
		Language: r.PostForm.Get("language"),
		NovelID:  r.PostForm.Get("novelId"),
	}, file)
	if err != nil {
		return transportError(err)
	}
	render.Status(r, http.StatusCreated)
	renderVolume(w, r, v)
	return nil
}

func (h *volumeHandler) getNovel(w http.ResponseWriter, r *http.Request) error {
	volumes, err := h.uc.ListByNovel(r.Context(), chi.URLParam(r, "novelId"))
	if err != nil {
		return transportError(err)
	}
	items := make([]render.M, len(volumes))
	for i, v := range volumes {
		items[i] = render.M{
			"id": decimalID(v.ID), "title": v.Title, "language": v.Language,
			"chapterCount": len(v.Chapters), "chapters": chapterItems(v.Chapters),
		}
	}
	render.JSON(w, r, render.M{"volumes": items})
	return nil
}

func renderVolume(w http.ResponseWriter, r *http.Request, v *usecase.PublishedVolume) {
	result := render.M{"id": decimalID(v.ID), "title": v.Title, "language": v.Language, "chapterCount": v.ChapterCount}
	if actor, err := httpx.AuthenticatedPrincipal(r); err == nil && actor.IsAdmin() {
		warnings := v.Warnings
		if warnings == nil {
			warnings = []string{}
		}
		result["originalFilename"], result["size"] = v.Source.Name, v.Source.Size
		result["parserVersion"], result["warnings"] = v.ParserVersion, warnings
	}
	render.JSON(w, r, result)
}

func (h *volumeHandler) reparse(w http.ResponseWriter, r *http.Request) error {
	id, err := httpx.ParseParamPositiveInt(r, "id", "卷 ID")
	if err != nil {
		return err
	}
	v, err := h.uc.Reparse(r.Context(), id)
	if err != nil {
		return transportError(err)
	}
	renderVolume(w, r, v)
	return nil
}
