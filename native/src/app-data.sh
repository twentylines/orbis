#!/bin/sh
# {record}
# Shows the app data from its disk at the usual place, before Docker starts. It needs nothing of Orbis, so it also works
# with an older version, without the dashboard and when Orbis is broken.
home={home}
path={path}
inner={inner}
uuid={uuid}
number={number}
marker={marker}
note="$home/.orbis-disk-missing"
umask 022

# The right folder: its number on the disk, the marker in it and the disk itself, all three.
right() {
  [ "$(cat "$1/.orbis-app-data" 2>/dev/null)" = "$marker" ] || return 1
  [ "$(stat -L -c %i "$1" 2>/dev/null)" = "$number" ] || return 1
  now=$(findmnt -n -o UUID -T "$1" 2>/dev/null | head -n 1 | tr -d ' ')
  [ -z "$now" ] || [ -z "$uuid" ] || [ "$now" = "$uuid" ]
}

search() {
  if right "$path"; then
    printf '%s' "$path"
  elif [ -n "$uuid" ]; then
    findmnt -n -l -o TARGET -S "UUID=$uuid" 2>/dev/null | while IFS= read -r place; do
      if right "${place%/}$inner"; then
        printf '%s' "${place%/}$inner"
        break
      fi
    done
  fi
}

if [ "$1" = stop ]; then
  while findmnt -n -M "$home" >/dev/null 2>&1; do
    umount "$home" || umount -l "$home" || exit 1
  done
  exit 0
fi

right "$home" && exit 0
if findmnt -n -M "$home" >/dev/null 2>&1; then
  echo "Something else is mounted at $home, so the app data on $path is not shown there." >&2
  exit 1
fi
mkdir -p "$home" || exit 1
if [ -n "$(find "$home" -mindepth 1 -maxdepth 1 ! -type f 2>/dev/null | head -n 1)" ]; then
  echo "$home has data of its own, so the app data on $path is not put over it." >&2
  exit 1
fi
[ "$(cat "$note" 2>/dev/null)" = "$path" ] || printf '%s\n' "$path" >"$note"
chattr +i "$home"

found=$(search)
if [ -z "$found" ]; then
  echo "The disk with the app data is not there. It belongs at $path." >&2
  exit 1
fi
mount --bind "$found" "$home" || exit 1
right "$home" && exit 0
umount "$home"
echo "$home did not show the right folder." >&2
exit 1
