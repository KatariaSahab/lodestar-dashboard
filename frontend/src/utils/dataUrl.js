// Where dashboard datasets (rasters, forecast images) are loaded from.
// VITE_DATA_BASE_URL set (e.g. https://<tunnel>/api/data) -> the NAS via the backend.
// Unset -> the copies bundled in public/ (served by GitHub Pages).
const NAS_DATA_BASE = (import.meta.env.VITE_DATA_BASE_URL || '').replace(/\/+$/, '');

export const datasetUrl = (path) =>
  NAS_DATA_BASE ? `${NAS_DATA_BASE}/${path}` : `${import.meta.env.BASE_URL}${path}`;
