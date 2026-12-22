import { create } from 'zustand';

type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting';

export const useConnectionStore = create<{
  status: ConnectionStatus;
  telemetryFresh: boolean;
  hostTelemetryFresh: boolean;
  setStatus: (status: ConnectionStatus) => void;
}>((set) => ({
  status: 'connecting',
  telemetryFresh: false,
  hostTelemetryFresh: false,
  setStatus: (status) => set({ status }),
}));
