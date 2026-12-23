import { useLayoutEffect, useRef, useState } from 'react';
import { DropdownMenuBoundary } from '@/components/ui/DropdownMenu/DropdownMenu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';

type SentinelSelectProps = {
  label: string;
  placeholder: string;
  name?: string;
  value: string;
  disabled?: boolean;
  options: { value: string; label: string }[];
  onValueChange: (value: string) => void;
};

export function SentinelSelect({ label, placeholder, options, ...props }: SentinelSelectProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [container, setContainer] = useState<HTMLDialogElement | null>(null);
  // A modal dialog makes portals outside its top layer inert.
  useLayoutEffect(() => setContainer(trigger.current?.closest('dialog') ?? null), []);

  return (
    <DropdownMenuBoundary container={container}>
      <Select ref={trigger} required={!!props.name} {...props}>
        <SelectTrigger label={label} className="sentinel-select">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent className="sentinel-options" collisionBoundary={[]}>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </DropdownMenuBoundary>
  );
}
