/**
 * Workspace — Live & Interactive Slides Grid
 */
import { motion } from 'framer-motion';
import useAppStore from '../../stores/appStore';
import { resolveAssetUrl } from '../../services/api';

export default function SlidesGrid({
  displaySlides = null,
  activeTime = null,
  isLivePreview = false,
  onSeek = null,
}) {
  const { slides, toggleSlideSelection, removeSlide } = useAppStore();
  const list = displaySlides || slides;

  let activeIdx = -1;
  if (typeof activeTime === 'number' && list.length > 0) {
    for (let i = 0; i < list.length; i++) {
      if ((list[i].timestampSeconds || 0) <= activeTime + 1) {
        activeIdx = i;
      } else {
        break;
      }
    }
  }

  return (
    <div className="slides-grid">
      {list.map((slide, index) => {
        const isPlayheadMatch = index === activeIdx;
        const key = `${slide.image}-${index}`;
        const selected = isLivePreview ? true : Boolean(slide.selected);

        return (
          <motion.div
            key={key}
            className={`slide-card ${selected ? 'selected' : ''} ${isPlayheadMatch ? 'active-playhead' : ''}`}
            onClick={() => {
              if (!isLivePreview) toggleSlideSelection(slide.id);
            }}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2 }}
          >
            <img
              className="slide-card-image"
              src={resolveAssetUrl(slide.image)}
              alt={`Slide at ${slide.timestamp}`}
              loading="lazy"
            />

            {!isLivePreview && (
              <div className="slide-card-actions">
                <button
                  type="button"
                  className="slide-card-action-btn"
                  title="Delete slide"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeSlide(slide.id);
                  }}
                >
                  🗑
                </button>
              </div>
            )}

            <div className="slide-card-checkbox" title={isLivePreview ? 'Streaming live' : 'Toggle selection'}>
              {selected ? '✓' : ''}
            </div>

            <div className="slide-card-info">
              <button
                type="button"
                className="badge badge-accent"
                style={{ fontSize: '0.72rem', border: '1px solid rgba(139,92,246,0.3)', cursor: 'pointer' }}
                title="Jump video player to this timestamp"
                onClick={(e) => {
                  e.stopPropagation();
                  onSeek?.(slide.timestampSeconds || 0);
                }}
              >
                ▶ {slide.timestamp}
              </button>
              <span style={{ color: 'var(--text-tertiary)', fontSize: '0.8rem' }}>
                #{index + 1}
              </span>
            </div>
          </motion.div>
        );
      })}
    </div>
  );
}
