import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Camera, Image as ImageIcon, Trash2, X } from 'lucide-react';
import { BOOK_COVER_PALETTE, type BookProject } from '../types/models';
import { findDuplicateTitleMatch } from '../storage/bookMerge';
import { getProjectCover } from '../storage/db';
import { resizeCoverImage } from '../utils/imageResize';
import { BookCover } from './BookCover';
import './BookEditorSheet.css';

export interface BookFormSubmission {
  title: string;
  author: string;
  description: string;
  coverColor: string;
  coverChange: 'keep' | 'replace' | 'remove';
  coverBlob?: Blob;
  coverMimeType?: string;
}

interface BookEditorSheetProps {
  open: boolean;
  initialProject?: BookProject | null;
  existingProjects?: readonly BookProject[];
  chapterCountsByProject?: ReadonlyMap<string, number>;
  onOpenExistingBook?: (projectId: string) => void;
  onClose: () => void;
  onSave: (data: BookFormSubmission) => Promise<void>;
  onDelete?: (projectId: string) => Promise<void>;
}

export const BookEditorSheet: React.FC<BookEditorSheetProps> = ({
  open,
  initialProject,
  existingProjects,
  chapterCountsByProject,
  onOpenExistingBook,
  onClose,
  onSave,
  onDelete,
}) => {
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [description, setDescription] = useState('');
  const [coverColor, setCoverColor] = useState<string>(BOOK_COVER_PALETTE[0].hex);

  const [coverChange, setCoverChange] = useState<'keep' | 'replace' | 'remove'>('keep');
  const [coverBlob, setCoverBlob] = useState<Blob | undefined>(undefined);
  const [coverMimeType, setCoverMimeType] = useState<string | undefined>(undefined);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [processingCover, setProcessingCover] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const libraryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const setSafePreview = (url: string | null) => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    previewUrlRef.current = url;
    setPreviewUrl(url);
  };

  useEffect(() => {
    if (!open) return;

    setConfirmDelete(false);
    setSaving(false);
    setProcessingCover(false);
    setCoverChange('keep');
    setCoverBlob(undefined);
    setCoverMimeType(undefined);

    if (initialProject) {
      setTitle(initialProject.title);
      setAuthor(initialProject.author);
      setDescription(initialProject.description);
      setCoverColor(initialProject.coverColor || BOOK_COVER_PALETTE[0].hex);

      if (initialProject.hasCover) {
        let active = true;
        void getProjectCover(initialProject.id).then((blob) => {
          if (!active || !blob) return;
          setSafePreview(URL.createObjectURL(blob));
        });
        return () => {
          active = false;
        };
      }
      setSafePreview(null);
    } else {
      setTitle('');
      setAuthor('');
      setDescription('');
      const randomColor =
        BOOK_COVER_PALETTE[Math.floor(Math.random() * BOOK_COVER_PALETTE.length)].hex;
      setCoverColor(randomColor);
      setSafePreview(null);
    }
  }, [open, initialProject]);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  const duplicateMatch = useMemo(() => {
    if (initialProject || !existingProjects?.length) return null;
    return findDuplicateTitleMatch(title, existingProjects);
  }, [existingProjects, initialProject, title]);

  if (!open) return null;

  const handleImagePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setProcessingCover(true);
    try {
      const resized = await resizeCoverImage(file);
      setCoverBlob(resized.blob);
      setCoverMimeType(resized.mimeType);
      setCoverChange('replace');
      setSafePreview(URL.createObjectURL(resized.blob));
    } finally {
      setProcessingCover(false);
    }
  };

  const handleRemoveCover = () => {
    setCoverBlob(undefined);
    setCoverMimeType(undefined);
    setCoverChange('remove');
    setSafePreview(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || saving || processingCover) return;
    setSaving(true);
    try {
      await onSave({
        title: title.trim(),
        author: author.trim(),
        description: description.trim(),
        coverColor,
        coverChange,
        coverBlob,
        coverMimeType,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!initialProject || !onDelete || saving) return;
    setSaving(true);
    try {
      await onDelete(initialProject.id);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="book-editor-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <form className="sheet-panel" onSubmit={handleSubmit}>
        <div className="sheet-header">
          <h2 id="book-editor-title" className="sheet-title">
            {initialProject ? 'Edit Book Details' : 'New Audiobook Project'}
          </h2>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            disabled={saving}
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>

        <div className="sheet-body">
          {/* Cover art picker */}
          <div className="book-editor-cover-row">
            <BookCover
              title={title || 'New Book'}
              author={author}
              coverColor={coverColor}
              previewUrl={previewUrl}
              size="md"
            />
            <div className="book-editor-cover-controls">
              <span className="field-label">Book Cover</span>
              <div className="book-editor-cover-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => libraryInputRef.current?.click()}
                >
                  <ImageIcon size={15} />
                  Photo
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => cameraInputRef.current?.click()}
                >
                  <Camera size={15} />
                  Camera
                </button>
                {previewUrl && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleRemoveCover}
                  >
                    Remove
                  </button>
                )}
              </div>
              <input
                ref={libraryInputRef}
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={handleImagePicked}
                aria-label="Choose cover photo from library"
              />
              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                onChange={handleImagePicked}
                aria-label="Take cover photo with camera"
              />

              {!previewUrl && (
                <div className="swatch-row" role="radiogroup" aria-label="Cloth cover color">
                  {BOOK_COVER_PALETTE.map((swatch) => (
                    <button
                      key={swatch.id}
                      type="button"
                      role="radio"
                      aria-checked={coverColor === swatch.hex}
                      aria-label={swatch.label}
                      className={`swatch-btn ${coverColor === swatch.hex ? 'swatch-btn--active' : ''}`}
                      style={{ backgroundColor: swatch.hex }}
                      onClick={() => setCoverColor(swatch.hex)}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="field">
            <label htmlFor="book-title-input" className="field-label">
              Book Title *
            </label>
            <input
              id="book-title-input"
              type="text"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. The Gruffalo"
              required
              autoFocus={!initialProject}
            />
            {duplicateMatch && (
              <div
                className="book-editor-duplicate-alert"
                role="status"
                data-testid="duplicate-book-warning"
              >
                <div className="book-editor-duplicate-alert__body">
                  <AlertTriangle
                    size={15}
                    className="book-editor-duplicate-alert__icon"
                  />
                  <span>
                    <strong>{duplicateMatch.title}</strong> already exists (
                    {chapterCountsByProject?.get(duplicateMatch.id) ?? 0}{' '}
                    {(chapterCountsByProject?.get(duplicateMatch.id) ?? 0) === 1
                      ? 'chapter'
                      : 'chapters'}
                    ).
                  </span>
                </div>
                {onOpenExistingBook && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm book-editor-duplicate-alert__action"
                    data-testid="open-existing-duplicate-btn"
                    onClick={() => onOpenExistingBook(duplicateMatch.id)}
                  >
                    Open Existing
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="field">
            <label htmlFor="book-author-input" className="field-label">
              Author
            </label>
            <input
              id="book-author-input"
              type="text"
              className="input"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              placeholder="e.g. Julia Donaldson"
            />
          </div>

          <div className="field">
            <label htmlFor="book-desc-input" className="field-label">
              Notes (optional)
            </label>
            <textarea
              id="book-desc-input"
              className="textarea"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional note, e.g. recorded while recovering from a cold…"
            />
          </div>

          {initialProject && onDelete && (
            <div className="book-editor-danger">
              {confirmDelete ? (
                <>
                  <span className="field-hint">
                    Delete this book and all local recordings?
                  </span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setConfirmDelete(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={handleDelete}
                      disabled={saving}
                    >
                      Confirm Delete
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <span className="field-hint">Remove this book from local library</span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 size={14} />
                    Delete Book
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="sheet-footer">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || processingCover || !title.trim()}
            id="save-book-btn"
          >
            {processingCover
              ? 'Processing cover…'
              : saving
                ? 'Saving…'
                : initialProject
                  ? 'Save Changes'
                  : 'Create Book'}
          </button>
        </div>
      </form>
    </div>
  );
};
