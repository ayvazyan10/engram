import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import StateLine from '../StateLine.js';
import { api } from '../../lib/api.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { useAuthStore } from '../../store/authStore.js';

vi.mock('../../lib/api.js', () => ({
  api: { health: vi.fn(), getEmbeddingStatus: vi.fn(), getSyncStatus: vi.fn(), getDecayPolicy: vi.fn() },
}));

const line = () => screen.getByRole('contentinfo');

beforeEach(() => {
  useNeuralStore.setState({ isConnected: true });
  useAuthStore.setState({ locked: false });
  vi.mocked(api.health).mockReset().mockResolvedValue({ status: 'ok', version: '1.0.0', uptime: 1 });
  vi.mocked(api.getEmbeddingStatus).mockReset().mockResolvedValue({ needsReEmbed: false } as never);
  vi.mocked(api.getSyncStatus).mockReset().mockResolvedValue({ enabled: false });
  vi.mocked(api.getDecayPolicy).mockReset().mockResolvedValue({ halfLifeDays: 7, archiveThreshold: 0.05, decayIntervalMs: 3_600_000 });
});

describe('StateLine', () => {
  it('says what the server says about itself', async () => {
    render(<StateLine />);
    await waitFor(() => expect(line()).toHaveTextContent('Server running'));
    expect(line()).toHaveTextContent('Search by meaning ready');
    expect(line()).toHaveTextContent('Sync off');
    expect(line()).toHaveTextContent('Upkeep every hour');
  });

  it('leaves out what it was not told, and says what is wrong', async () => {
    vi.mocked(api.health).mockRejectedValue(new Error('down'));
    vi.mocked(api.getEmbeddingStatus).mockRejectedValue(new Error('down'));
    vi.mocked(api.getDecayPolicy).mockResolvedValue({ halfLifeDays: 7, archiveThreshold: 0.05 });
    vi.mocked(api.getSyncStatus).mockResolvedValue({ enabled: true, state: 'error' });
    render(<StateLine />);
    await waitFor(() => expect(line()).toHaveTextContent('Server not answering'));
    expect(line()).toHaveTextContent('Sync failing');
    expect(line()).not.toHaveTextContent('Search by meaning');
    expect(line()).not.toHaveTextContent('Upkeep');
  });

  it('says whether live updates are connected', () => {
    render(<StateLine />);
    expect(screen.getByRole('status')).toHaveTextContent('Live updates on');
    act(() => useNeuralStore.setState({ isConnected: false }));
    expect(screen.getByRole('status')).toHaveTextContent('Live updates off');
  });

  it('asks the server again when the live connection goes or comes', async () => {
    render(<StateLine />);
    await waitFor(() => expect(line()).toHaveTextContent('Server running'));
    vi.mocked(api.health).mockRejectedValue(new Error('down'));
    act(() => useNeuralStore.setState({ isConnected: false }));
    await waitFor(() => expect(line()).toHaveTextContent('Server not answering'));
    vi.mocked(api.health).mockResolvedValue({ status: 'ok', version: '1.0.0', uptime: 1 });
    act(() => useNeuralStore.setState({ isConnected: true }));
    await waitFor(() => expect(line()).toHaveTextContent('Server running'));
  });

  it('asks nothing behind the unlock gate', () => {
    useAuthStore.setState({ locked: true });
    render(<StateLine />);
    expect(api.health).not.toHaveBeenCalled();
  });
});
