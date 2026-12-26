import { claudeMark } from './provider-marks';
import type { DrawnBlock } from '@runtipi/common/schemas/template-view';
import { markPrefix } from '@runtipi/common/schemas/theme/basics';
import type { WidgetIcon } from '@runtipi/common/schemas/theme/registry';
import {
  IconAlertTriangle,
  IconApps,
  IconBattery3,
  IconBell,
  IconBike,
  IconBolt,
  IconBook,
  IconBox,
  IconBrandOpenai,
  IconCalendar,
  IconCar,
  IconChartBar,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconCloud,
  IconCloudRain,
  IconCode,
  IconCoins,
  IconCpu,
  IconDatabase,
  IconDeviceGamepad2,
  IconDeviceSdCard,
  IconDownload,
  IconDroplet,
  IconExclamationMark,
  IconFlame,
  IconGauge,
  IconHeart,
  IconHistory,
  IconHome,
  IconLayoutGrid,
  IconLeaf,
  IconListDetails,
  IconLock,
  IconMail,
  IconMapPin,
  IconMessageCircle,
  IconMoon,
  IconMovie,
  IconMusic,
  IconNetwork,
  IconPhone,
  IconPhoto,
  IconPlane,
  IconPlayerPlay,
  IconPlug,
  IconRecycle,
  IconRefresh,
  IconServer,
  IconShield,
  IconShoppingCart,
  IconSnowflake,
  IconSparkles,
  IconStar,
  IconSun,
  IconTemperature,
  IconTool,
  IconTrain,
  IconTrash,
  IconUpload,
  IconUsers,
  IconWifi,
  IconWind,
  IconWorld,
  type Icon,
} from '@tabler/icons-react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useLook } from '@/modules/themes/active-look';

const icons: Record<WidgetIcon, Icon> = {
  processor: IconCpu,
  memory: IconDeviceSdCard,
  disk: IconDatabase,
  network: IconNetwork,
  apps: IconLayoutGrid,
  updates: IconRefresh,
  tasks: IconListDetails,
  clock: IconClock,
  ai: IconSparkles,
  power: IconBolt,
  sun: IconSun,
  moon: IconMoon,
  cloud: IconCloud,
  rain: IconCloudRain,
  snow: IconSnowflake,
  wind: IconWind,
  temperature: IconTemperature,
  water: IconDroplet,
  fire: IconFlame,
  leaf: IconLeaf,
  battery: IconBattery3,
  plug: IconPlug,
  car: IconCar,
  train: IconTrain,
  bike: IconBike,
  plane: IconPlane,
  home: IconHome,
  location: IconMapPin,
  calendar: IconCalendar,
  bell: IconBell,
  mail: IconMail,
  chat: IconMessageCircle,
  phone: IconPhone,
  people: IconUsers,
  heart: IconHeart,
  star: IconStar,
  play: IconPlayerPlay,
  music: IconMusic,
  film: IconMovie,
  book: IconBook,
  picture: IconPhoto,
  game: IconDeviceGamepad2,
  download: IconDownload,
  upload: IconUpload,
  speed: IconGauge,
  wifi: IconWifi,
  world: IconWorld,
  server: IconServer,
  container: IconBox,
  backup: IconHistory,
  code: IconCode,
  money: IconCoins,
  cart: IconShoppingCart,
  chart: IconChartBar,
  shield: IconShield,
  lock: IconLock,
  bin: IconTrash,
  recycle: IconRecycle,
  tools: IconTool,
  alert: IconAlertTriangle,
  check: IconCheck,
  next: IconChevronRight,
};
const marks: Record<string, () => React.JSX.Element> = {
  claude: () => (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={claudeMark} />
    </svg>
  ),
  openai: () => <IconBrandOpenai aria-hidden="true" />,
  orbis: () => <OrbisLogo />,
};

type Source = 'brand' | 'app' | undefined;
const sourceOf = (name = ''): Source => (name.startsWith(markPrefix) ? 'brand' : name.startsWith('app:') ? 'app' : undefined);
export const iconSource = (name?: string) => {
  const source = sourceOf(name);
  return source ? { 'data-source': source } : {};
};

/** An icon of Orbis or of the active theme, the mark of a provider or the logo of an app. Whoever draws it says in words what it is. */
export function WidgetPicture({ name, small = false }: { name: string; small?: boolean }) {
  const own = useLook()?.theme?.icons?.[`widget.${name}`];
  if (sourceOf(name) === 'app') return <AppLogo urn={name.slice(4)} />;
  if (sourceOf(name) === 'brand') {
    const Mark = marks[name.slice(markPrefix.length)] ?? IconApps;
    return <Mark />;
  }
  if (own) return <img src={small ? own.small : own.large} alt="" draggable={false} />;
  const Drawn = Object.hasOwn(icons, name) ? icons[name as WidgetIcon] : IconApps;
  return <Drawn stroke={1.75} aria-hidden="true" />;
}

const toneWords = { success: 'good', warning: 'needs attention', error: 'has a problem' };
/** One icon standing on its own. Only something that needs somebody gets a mark. */
export function BlockIcon({ block, own }: { block: DrawnBlock; own: Record<string, string> }) {
  const { icon, label, tone, off, tint } = block;
  if (!icon) return null;
  const words = [label, off && 'not running', tone && tone !== 'success' && toneWords[tone]].filter(Boolean).join(', ');
  return (
    <span
      part="icon"
      {...iconSource(icon)}
      data-level={tone}
      data-status={off && 'stopped'}
      data-tint={tint}
      {...(words ? { role: 'img', 'aria-label': words } : { 'aria-hidden': true })}
      {...own}
    >
      <WidgetPicture name={icon} />
      {tone && tone !== 'success' ? (
        <span part="icon.mark">
          <IconExclamationMark stroke={3} aria-hidden="true" />
        </span>
      ) : null}
    </span>
  );
}
