/**
 * VidSlides — Zustand State Store
 */
import { create } from 'zustand';

// Older builds cached full slide lists here; their images expire server-side, so drop them.
try {
  localStorage.removeItem('vidslides_cache');
  localStorage.removeItem('vidslides_freeUsageDone');
} catch { /* ignore */ }

const useAppStore = create((set, get) => ({
  // ── Processing State ─────────────────────────
  processingState: 'idle', // idle | validating | preflight | processing | success | error
  currentJobId: null,
  videoUrl: '',
  videoMeta: null,
  slides: [],
  partialSlides: [],
  logs: [],
  timings: null,
  progress: { step: '', percent: 0, message: '' },
  error: null,
  options: {
    mode: 'smart',
    density: 'default',
    preset: 'auto',
    quality: 720,
    intervalSeconds: 15,
    startTime: '',
    endTime: '',
    ignoreWebcam: false,
  },

  // ── Account (optional; every feature is free without signing in) ──
  isLoggedIn: localStorage.getItem('vidslides_isLoggedIn') === 'true',
  user: JSON.parse(localStorage.getItem('vidslides_user') || 'null'),

  // ── Engine (cloud server or the user's own local engine) ──
  engine: { mode: 'unknown', origin: '', localUnavailable: false },
  setEngine: (engine) => set({ engine }),

  // URL queued to process as soon as the studio mounts (e.g. reopening a project)
  pendingUrl: null,
  setPendingUrl: (pendingUrl) => set({ pendingUrl }),

  // ── Workspace ────────────────────────────────
  activeSection: 'new-video', // new-video | projects | exports | analytics
  sidebarOpen: false,

  // ── Projects ─────────────────────────────────
  projects: JSON.parse(localStorage.getItem('vidslides_projects') || '[]'),

  // ── Analytics ────────────────────────────────
  analytics: JSON.parse(localStorage.getItem('vidslides_analytics') || '{"videosProcessed":0,"slidesGenerated":0,"history":[]}'),

  // ── Actions ──────────────────────────────────

  setProcessingState: (state) => set({ processingState: state }),
  setVideoUrl: (videoUrl) => set({ videoUrl }),
  setVideoMeta: (meta) => set({ videoMeta: meta }),
  setSlides: (slides) => set({ slides: slides.map((s, i) => ({ ...s, selected: true, id: i })) }),
  setPartialSlides: (partialSlides) => set({
    partialSlides: (partialSlides || []).map((s, i) => ({ ...s, id: i })),
  }),
  setLogs: (logs) => set({ logs: Array.isArray(logs) ? logs : [] }),
  setTimings: (timings) => set({ timings }),
  setProgress: (progress) => set({ progress }),
  setOptions: (patch) => set((state) => ({ options: { ...state.options, ...patch } })),
  removeSlide: (id) => set((state) => ({
    slides: state.slides.filter((s) => s.id !== id),
  })),
  insertCapturedSlide: (newSlide) => set((state) => {
    const merged = [
      ...state.slides.map((s) => ({ ...s })),
      { ...newSlide, selected: true, captured: true },
    ]
      .sort((a, b) => (a.timestampSeconds || 0) - (b.timestampSeconds || 0))
      .map((s, i) => ({ ...s, id: i }));
    return { slides: merged };
  }),
  setError: (error) => set((state) => ({
    error,
    processingState: error
      ? 'error'
      : (state.processingState === 'error' ? 'idle' : state.processingState),
  })),
  setActiveSection: (section) => set({ activeSection: section }),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),

  toggleSlideSelection: (id) => set((state) => ({
    slides: state.slides.map(s => s.id === id ? { ...s, selected: !s.selected } : s),
  })),

  selectAllSlides: () => set((state) => ({
    slides: state.slides.map(s => ({ ...s, selected: true })),
  })),

  deselectAllSlides: () => set((state) => ({
    slides: state.slides.map(s => ({ ...s, selected: false })),
  })),

  // Mock login
  login: (name = 'User') => {
    const user = { name, avatar: name.charAt(0).toUpperCase() };
    localStorage.setItem('vidslides_isLoggedIn', 'true');
    localStorage.setItem('vidslides_user', JSON.stringify(user));
    set({ isLoggedIn: true, user });
  },

  logout: () => {
    localStorage.removeItem('vidslides_isLoggedIn');
    localStorage.removeItem('vidslides_user');
    set({ isLoggedIn: false, user: null });
  },

  // Save as project (metadata only; slides are re-served by the engine's cache)
  saveProject: (project) => {
    const projects = [project, ...get().projects.filter(p => p.videoId !== project.videoId)].slice(0, 100);
    try {
      localStorage.setItem('vidslides_projects', JSON.stringify(projects));
    } catch { /* ignore quota errors */ }
    set({ projects });
  },

  deleteProject: (videoId) => {
    const projects = get().projects.filter(p => p.videoId !== videoId);
    localStorage.setItem('vidslides_projects', JSON.stringify(projects));
    set({ projects });
  },

  // Update analytics
  updateAnalytics: (slidesCount, durationMs = 0) => {
    const analytics = get().analytics;
    analytics.videosProcessed += 1;
    analytics.slidesGenerated += slidesCount;
    analytics.history.push({
      date: new Date().toISOString(),
      slides: slidesCount,
      ...(durationMs > 0 ? { durationMs } : {}),
    });
    analytics.history = analytics.history.slice(-500);
    try {
      localStorage.setItem('vidslides_analytics', JSON.stringify(analytics));
    } catch { /* ignore quota errors */ }
    set({ analytics: { ...analytics } });
  },

  // Reset processing state
  resetProcessing: () => set({
    processingState: 'idle',
    videoMeta: null,
    slides: [],
    partialSlides: [],
    logs: [],
    timings: null,
    progress: { step: '', percent: 0, message: '' },
    error: null,
  }),
}));

export default useAppStore;
