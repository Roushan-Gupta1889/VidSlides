/**
 * Workspace Page
 */
import { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import Sidebar from '../components/workspace/Sidebar';
import TopBar from '../components/workspace/TopBar';
import VideoInput from '../components/workspace/VideoInput';
import DownloaderPanel from '../components/workspace/DownloaderPanel';
import ProjectsList from '../components/workspace/ProjectsList';
import AnalyticsDashboard from '../components/workspace/AnalyticsDashboard';
import useAppStore from '../stores/appStore';
import { initEngine } from '../services/api';

export default function Workspace() {
  const { activeSection, setActiveSection, setEngine } = useAppStore();
  const [searchParams] = useSearchParams();

  useEffect(() => {
    const section = searchParams.get('section');
    if (section) setActiveSection(section);
  }, [searchParams, setActiveSection]);

  useEffect(() => {
    initEngine().then(setEngine);
  }, [setEngine]);

  const renderSection = () => {
    switch (activeSection) {
      case 'new-video':
        return <VideoInput />;
      case 'downloader':
        return <DownloaderPanel />;
      case 'projects':
        return <ProjectsList />;
      case 'exports':
        return (
          <div style={{ textAlign: 'center', paddingTop: 'var(--space-3xl)', color: 'var(--text-tertiary)' }}>
            <div style={{ fontSize: '3rem', marginBottom: 'var(--space-lg)' }}>📥</div>
            <h2 style={{ fontSize: '1.3rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 'var(--space-sm)' }}>
              Export History
            </h2>
            <p style={{ fontSize: '0.9rem' }}>Your PDF and PPT exports will appear here.</p>
          </div>
        );
      case 'analytics':
        return <AnalyticsDashboard />;
      default:
        return <VideoInput />;
    }
  };

  return (
    <div className="workspace">
      <Sidebar />
      <TopBar />
      <main className="workspace-main">
        {renderSection()}
      </main>
    </div>
  );
}
