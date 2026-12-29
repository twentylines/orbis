import type { HostGpu, HostSensors } from '@runtipi/common/schemas';
import { bytes } from './system-readings';

/** An older server only knows the name that Linux gave the card. */
export const nameGpus = (data: HostSensors): HostSensors =>
  data.available
    ? {
        ...data,
        gpus: data.gpus.map((gpu) =>
          /^(?:card\d+|[\da-f]{4,8}:[\da-f]{2}:.*)$/i.test(gpu.label) ? { ...gpu, label: `${gpu.vendor ?? ''} graphics`.trim() } : gpu,
        ),
      }
    : data;

/** The model without its maker, for places with little room. */
export const shortGpu = (name: string) => name.replace(/^(?:nvidia|amd|intel|broadcom) (?=\S*[A-Z])/i, '');

export const gpuDriver = ({ driver, driverVersion }: HostGpu) => (driver ? `Driver ${driverVersion ?? driver}` : null);

const watts = (value: number) => `${value < 10 ? value.toFixed(1) : Math.round(value)} W`;
const clock = (mhz: number) => (mhz === 0 ? 'Idle' : mhz >= 1000 ? `${(mhz / 1000).toFixed(2)} GHz` : `${Math.round(mhz)} MHz`);

const plain = (value: number) => bytes(value).replace('.0 ', ' ');
export const gpuMemory = ({ memoryUsedBytes: used, memoryTotalBytes: total }: HostGpu) =>
  used != null ? `${plain(used)}${total ? ` of ${plain(total)}` : ''}` : total ? plain(total) : null;

/** What the driver of a card tells besides how busy it is. Nothing stands for what it does not tell. */
export function gpuFacts(gpu: HostGpu): (readonly [string, string])[] {
  const { celsius, watts: power, wattsLimit, clockMhz, fanPercent, fanRpm } = gpu;
  const facts: (readonly [string, string | null])[] = [
    ['Memory', gpuMemory(gpu)],
    ['Temperature', celsius != null ? `${Math.round(celsius)} °C` : null],
    ['Power', power != null ? `${watts(power)}${wattsLimit ? ` of ${Math.round(wattsLimit)} W` : ''}` : null],
    ['Clock', clockMhz != null ? clock(clockMhz) : null],
    [
      'Fan',
      fanPercent != null
        ? fanPercent
          ? `${Math.round(fanPercent)}%`
          : 'Off'
        : fanRpm != null
          ? fanRpm
            ? `${Math.round(fanRpm)} rpm`
            : 'Off'
          : null,
    ],
  ];
  return facts.filter((fact): fact is readonly [string, string] => fact[1] !== null);
}
