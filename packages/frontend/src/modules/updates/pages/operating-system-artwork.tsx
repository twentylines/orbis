import { IconBrandRedhat, IconBrandUbuntu, IconDeviceDesktopCog } from '@tabler/icons-react';
import './operating-system-artwork.css';
import endeavourLogo from './distributions/endeavouros.svg';
import fedoraLogo from './distributions/fedora.svg';
import archlinuxLogo from './distributions/archlinux.svg';
import raspberrypiLogo from './distributions/raspberrypi.svg';
import centosLogo from './distributions/centos.svg';
import almalinuxLogo from './distributions/almalinux.svg';
import rockylinuxLogo from './distributions/rockylinux.svg';
import opensuseLogo from './distributions/opensuse.svg';
import linuxmintLogo from './distributions/linuxmint.svg';
import manjaroLogo from './distributions/manjaro.svg';
import alpinelinuxLogo from './distributions/alpinelinux.svg';
import nixosLogo from './distributions/nixos.svg';
import gentooLogo from './distributions/gentoo.svg';
import elementaryLogo from './distributions/elementary.svg';
import poposLogo from './distributions/popos.svg';
import zorinLogo from './distributions/zorin.svg';
import debianLogo from './debian-open-use.svg';

const distributions = [
  { name: /^ubuntu(?:\s|$)/i, brand: 'ubuntu' },
  { name: /^debian(?:\s|$)/i, brand: 'debian', logo: debianLogo },
  { name: /^fedora(?:\s|$)/i, brand: 'fedora', logo: fedoraLogo },
  { name: /^arch(?: linux)?(?:\s|$)/i, brand: 'archlinux', logo: archlinuxLogo },
  { name: /^(?:raspberry pi os|raspbian)(?:\s|$)/i, brand: 'raspberrypi', logo: raspberrypiLogo },
  { name: /^centos(?:\s|$)/i, brand: 'centos', logo: centosLogo },
  { name: /^almalinux(?:\s|$)/i, brand: 'almalinux', logo: almalinuxLogo },
  { name: /^rocky linux(?:\s|$)/i, brand: 'rockylinux', logo: rockylinuxLogo },
  { name: /^opensuse(?:\s|$)/i, brand: 'opensuse', logo: opensuseLogo },
  { name: /^linux mint(?:\s|$)/i, brand: 'linuxmint', logo: linuxmintLogo },
  { name: /^endeavouros(?:\s|$)/i, brand: 'endeavouros', logo: endeavourLogo },
  { name: /^manjaro(?:\s|$)/i, brand: 'manjaro', logo: manjaroLogo },
  { name: /^alpine linux(?:\s|$)/i, brand: 'alpinelinux', logo: alpinelinuxLogo },
  { name: /^nixos(?:\s|$)/i, brand: 'nixos', logo: nixosLogo },
  { name: /^gentoo(?:\s|$)/i, brand: 'gentoo', logo: gentooLogo },
  { name: /^elementary os(?:\s|$)/i, brand: 'elementary', logo: elementaryLogo },
  { name: /^pop!_os(?:\s|$)/i, brand: 'popos', logo: poposLogo },
  { name: /^zorin os(?:\s|$)/i, brand: 'zorin', logo: zorinLogo },
  { name: /^red hat enterprise linux(?:\s|$)/i, brand: 'redhat' },
] as const;
export const distributionNames = [
  'Ubuntu',
  'Debian',
  'Fedora',
  'Arch Linux',
  'Raspberry Pi OS',
  'Linux Mint',
  'openSUSE',
  'CentOS',
  'AlmaLinux',
  'Rocky Linux',
  'Manjaro',
  'EndeavourOS',
  'NixOS',
  'Alpine Linux',
  'Gentoo',
  'Pop!_OS',
  'Zorin OS',
  'elementary OS',
];

export function OperatingSystemArtwork({ name, compact = false }: { name: string; compact?: boolean }) {
  const distribution = distributions.find((item) => item.name.test(name.trim()));
  const brand = distribution?.brand ?? 'system';
  return (
    <span className={compact ? 'distro-mark' : 'desktop-updates-artwork'} data-brand={brand} aria-hidden="true">
      {brand === 'ubuntu' ? (
        <IconBrandUbuntu stroke={1.75} />
      ) : distribution && 'logo' in distribution ? (
        <img src={distribution.logo} width={48} height={48} alt="" />
      ) : brand === 'redhat' ? (
        <IconBrandRedhat stroke={1.75} />
      ) : (
        <IconDeviceDesktopCog stroke={1.55} />
      )}
    </span>
  );
}
