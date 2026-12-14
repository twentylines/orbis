# Monitor data sources and limits

`GET /api/system/containers` requires the existing authenticated session or CLI guard. The backend uses its existing Docker connection; the browser receives selected readings only. Container inspection data, environment variables, healthcheck logs, commands, filesystem mounts, and the Docker socket are not returned.

The sampler shares one result across viewers for five seconds, coalesces concurrent requests, limits Docker calls to four containers at a time, and aborts a sample after four seconds. It includes up to 200 containers and reports any omitted count. Sampling is requested by visible browser views and pauses in background tabs. It keeps only the previous CPU counters in memory.

CPU follows [Docker Engine's delta calculation](https://docs.docker.com/reference/api/engine/version/v1.51/): 100% represents one CPU core, so multi-core workloads can exceed 100%. The first one-shot reading may need another sample before CPU can be calculated. Memory subtracts reclaimable inactive file cache, with a cgroup v1 cache fallback. Network and block I/O values are cumulative container counters. Missing or unsupported values remain unavailable.

App containers are associated through `runtipi.appurn`, or the existing Compose project name for older installations. Multi-container app health is conservative: an unhealthy service takes precedence, a restarting/starting service remains starting, a partly stopped app is labelled partly stopped, and only all-running, all-healthy checked containers produce “Healthy.” Running containers without configured healthchecks are labelled “No healthcheck.”

The workspace combines CPU, memory, container network, and runtime storage in System status. Home and Monitor show uptime from the existing system telemetry instead of the sample timestamp, formatted as days, hours and minutes. With the host-proc mount configured, the collector reads the server's `/proc/uptime`; it does not count how long the Orbis container has been running.

The Usage section and expanded Monitor rank containers by CPU or memory, highest first. This list covers Docker workloads. Monitor also provides separate Host processes and hardware sensor sections. Sensor capabilities depend on the host; see [temperatures, fans and GPUs](#temperatures-fans-and-gpus).

## Host devices

Beta42 adds authenticated `GET /api/system/host-telemetry` and Monitor's Host devices section. The existing restricted Linux helper exposes only a fixed, zero-argument `GET /v1/telemetry` on its private Unix socket. A missing helper, older helper or unavailable capability remains explicit; Orbis core-container capacity/network readings retain their separate headings. This requires the updated helper and core; the older beta41 core does not include this feature.

Mounted filesystem capacity comes from host `statvfs`, not the container's mount namespace. The list skips kernel/in-memory filesystems and temporary container overlay mounts, preserving the host root even on an overlay-based host. Mount source and option fields are never returned because they can contain credentials. Available capacity can differ from total minus used because filesystems reserve space. Bind mounts can share capacity; their values are not added into a fake total.

Interface totals come from `/proc/net/dev`; link state, link speed and identity come from selected sysfs files. Loopback is excluded. Whole-device I/O comes from `/proc/diskstats`, excluding partitions and loop/ram/CD devices. Read/write rates use actual monotonic elapsed time and [Linux's fixed 512-byte counter sectors](https://docs.kernel.org/block/stat.html). Active time follows the kernel I/O-time counter and is approximate, especially with concurrent I/O; it is not a claim of drive saturation. Layered devices can share the same traffic, so no aggregate is fabricated. Counter resets, replaced device identities, the first sample and gaps over 60 seconds produce unavailable rates until two recent samples exist. [Kernel counter definitions](https://docs.kernel.org/admin-guide/iostats.html) describe these limits.

Orbis Host samples network and disk counters on demand at most once every 900 ms. A separate worker checks filesystems and batteries at most once every ten seconds. Only one worker of each kind runs at a time, so slow filesystem probes cannot stall the counter stream. Each group returns at most 32 items and reports omissions and partial failures. Samples become stale after 30 seconds.

The backend validates each field, limits responses to 256 KiB and uses a two-second socket timeout. Concurrent reads share one request. Fresh results expire 800 ms after the request starts. Unavailable or stale results expire two seconds after completion. Visible Monitor sections that show Host readings poll every second. Hidden and minimized views stop polling.

Monitor uses readable directory-boundary wrapping, with full-text/title ellipsis for unusually long individual identifiers. Facts reflow as text grows. Automatic refresh preserves reading position. Successful Retry restores keyboard focus to the surviving Host devices heading, using only the minimum padded scroll adjustment when that target is behind the chrome. It does not move focus away from another control the user selected.

## Host process rankings

Authenticated `GET /api/system/host-processes` reads only the fixed, zero-argument `GET /v1/processes` on the private helper socket. Older or missing helpers report the missing capability without exposing raw errors. The new helper module is `orbis-host-processes.py`; core updates do not replace that installed module. Published beta43 includes the Monitor presentation; older beta42 does not include process rankings.

The collector reads only numeric, canonical `/proc/PID/stat` entries. It selects PID, printable process name, CPU time and resident memory; it never reads command arguments, environment, executable links or process-owner details and has no signal/control operation. CPU compares user plus system clock ticks for the same PID/start time across actual monotonic intervals of 2–60 seconds. 100% is one CPU core; multi-threaded processes can exceed it. New/reused PIDs, counter resets and long gaps wait for another sample. RSS uses the host page size and is approximate; shared pages and container processes overlap other readings, so totals are not fabricated. [Linux stat definitions](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html) and [kernel RSS accounting](https://docs.kernel.org/filesystems/proc.html) describe these semantics.

At most 8,192 processes and one second of scan work are attempted per sample, with a 4 KiB bound per stat file. A single on-demand daemon worker runs at most once every ten seconds, independently of filesystem probes. It retains bounded prior counters and top-20 heaps for CPU and memory, ordered highest first with PID ties. Unreadable/exited processes and limited scans remain explicit. The first memory sample is usable immediately; CPU waits for a comparison. Old samples become stale after 30 seconds. The backend shares requests, validates counts/order/identities, selects fields, caps responses at 256 KiB and ends requests after two seconds. A two-second warming cache exposes the first CPU comparison promptly, then ready reads share ten seconds.

The interface retains one previous valid CPU snapshot when a fresh response has readable processes but no CPU comparisons. It clearly marks the original timestamp/values/coverage as previous; Memory uses the current response. New valid CPU rankings replace the retained data, and an initial warmup without history invents no rows. This avoids a temporary list collapse forcing a focused reading position to the new scroll-range end.

## Recorded history

`GET /api/system/history?range=5m|1h|24h|7d` requires the same authentication guard. Other values, including repeated query parameters, are rejected. The backend samples the existing shared system collector every ten seconds, even without a browser connected. It does not run background Docker inspections for history. Browser history requests stop in background tabs and share a single query across the four charts.

The latest hour has at most 360 individual samples in memory. Seven days of minute aggregates contain only timestamps, source scope, counts, sums and peaks for CPU, host memory usage, and core-container network rates. Each metric has its own valid-sample count; missing values remain missing. A CPU source change within an aggregate makes that aggregate's CPU value unavailable, so host and core CPU readings are never averaged together.

Minute summaries append to `/data/state/orbis-metrics/minutes-v1.jsonl` in a private directory (`0700`, journal `0600`). The journal is compacted atomically about once an hour; expired rows can remain on disk until that compaction, while API ranges and memory are pruned to seven days. Reads reject files above 8 MiB, excessive record counts, invalid timestamps and impossible aggregates. At most 10,081 minute buckets are retained in memory, and API output is capped at 720 points. Minute appends avoid rewriting a multi-day file for every reading.

On graceful shutdown, the current partial minute is flushed through Nest's shutdown hooks. A forced kill can lose up to the current unsaved minute; `persistedThrough` identifies the last successful save. A valid journal reloads on restart. Corrupt storage is preserved, valid earlier rows remain readable, and collection continues in bounded memory with an explicit storage warning. A write failure also keeps current readings available and attempts a later compacted checkpoint.

The 5-minute view uses recent individual readings with saved minute summaries before the current process's recent buffer. Longer ranges use sample-weighted 1-minute, 5-minute and 30-minute averages, retaining peaks and counts for inspection. Averages describe actual samples, not an assumption of continuous coverage. No samples are created for downtime. The charts use real time coordinates, break lines across missing readings, collection gaps and CPU source changes, and label the selected time range. Pointer inspection and Left/Right/Home/End keyboard controls reveal timestamps, averages, peaks and source labels.

Published beta43 history covers aggregate CPU, host memory, and core-network rates. It does not record per-container history, host disk throughput, or sensors. Current per-container readings remain available separately.

Chart axes size to their labels instead of using a fixed pixel allowance. Time labels wrap when space is limited. Inspection details appear in the document flow below the plot so enlarged text does not cover subsequent core rows; keyboard Left/Right/Home/End and the slider's complete value description remain available.

## Per-device history

Select a disk or network interface in Monitor to see averages, peaks and sample counts for a time range. Older host helpers can still provide current readings even if they cannot identify a device across samples.

Authenticated `GET /api/system/host-history?range=5m|1h|24h|7d&device=network:NAME|disk:NAME` selects one logical device; an omitted device selects the first retained device. Invalid ranges, duplicate parameters, unsupported names and paths return 400. Selection only looks up already collected data. It never selects a helper command or filesystem path.

A single server timer samples the existing coalesced host collector every ten seconds without requiring a browser. It retains at most 64 logical device names, ten-second readings for five minutes in memory, minute summaries for one hour, five-minute summaries for 24 hours and 30-minute summaries for seven days. Each rate has its own sample-weighted average, peak and count; missing samples are never filled with zero. The API returns at most 720 points and reports omitted, unidentified and evicted devices. Failed disk/network groups remain explicit while valid groups continue recording; failure of both groups does not appear as healthy collection. Filesystem-only failures do not affect this separate device history. Disk active time retains the kernel-counter limitations above; layered devices are not summed.

The helper adds only an opaque generation digest derived from canonical Linux boot and kernel-device identities. Raw boot IDs, MAC addresses and hardware serial numbers are not returned. A changed identity breaks the series; mixed generations within an aggregate make that aggregate unavailable. An older helper continues to supply current readings while its devices explicitly lack recordable identities.

The separate `/data/state/orbis-host-history/devices-v1.jsonl` journal has a 32 MiB/4,096-record bound and private 700/600 directory/file modes. Completed-minute checkpoints append all retained tier updates; periodic atomic compaction discards expired/evicted data. A single bounded pending map coalesces writes even when storage stalls. Graceful shutdown also saves partial buckets. Unsaved readings can be lost on a forced stop; `persistedThrough` identifies the last successful save. Restart uses saved summaries until new recent samples exist, without counting the restored partial minute twice. Unsafe modes, symlinks, corruption and oversized files preserve the original bytes and expose unavailable storage while bounded collection continues in memory.

Monitor now provides a single device selector with device-specific Download/Upload or Read/Write/Active time charts. Range and device stay in the URL, including links from the current readings. The first resolved device is pinned so catalogue growth cannot silently change the inspected device. Visible queries refresh every ten seconds for five minutes and every thirty seconds for longer ranges; hidden/minimized queries pause. Pending device/range changes retain the selector and focus without relabelling old metric readings as the new device. Pointer and native keyboard inspection reveal averages, peaks and actual sample counts. Small chart containers move the scale above a full-width plot; long identifiers retain their full accessible names.
## Drive health

Open **Monitor → Drive health** to view readings and history for each drive. For SATA, SCSI and NVMe devices, install `smartmontools` on the host. Some USB adapters need SAT passthrough. Orbis tries that mode on compatible bridges and respects standby when the device can report it. Virtual disks and some controllers hide the underlying device's SMART data.

For eMMC, the host can read kernel lifetime bands and end-of-life warnings without SMART tools. SD cards may report only identity and capacity. An unavailable reading means Orbis cannot verify health. Self-tests appear only on devices that report support.

## Temperatures, fans and GPUs

Sensor availability depends on the hardware, its Linux drivers and the installed host helper. Physical readings have not been verified across all hardware.

### Read contract

Authenticated `GET /api/system/host-sensors` reads only the fixed, zero-argument `GET /v1/sensors` on the private host-helper socket. The browser supplies no command, device path or sensor configuration. Missing/older helpers remain explicit. The installer includes the new `orbis-host-sensors.py` module; updating the core alone does not install it.

The helper reads selected attributes beneath Linux `/sys/class/hwmon` and `/sys/class/drm`. It starts no commands, installs no drivers, opens no device nodes and writes no hardware settings. Temperature values follow the kernel hwmon units and are converted to Celsius; fan readings use RPM. Faulted or explicitly disabled channels have no numeric reading. Invalid flags or input values remain unavailable; valid zero RPM remains zero. Labels identify the kernel chip/channel without claiming a motherboard-specific calibration. The [kernel hwmon contract](https://docs.kernel.org/hwmon/sysfs-interface.html) defines these readings and fault flags. Nonstandard voltage channels and board-specific userspace conversions are outside this collector.

DRM cards provide an opaque ID, card label, selected vendor name and driver name where exposed. Utilisation/VRAM fields are read only for the `amdgpu` ABI; memory is bytes and busy time is the driver's reported percentage. Other drivers retain identity with unavailable metrics rather than borrowing AMD's meaning or inventing zeros. NVIDIA proprietary-tool readings and Intel performance-counter collection are not implemented by this command-free collector. GPU temperatures/fans remain in their kernel hwmon groups. [AMDGPU activity semantics](https://docs.kernel.org/gpu/amdgpu/thermal.html) and [VRAM attributes](https://docs.kernel.org/gpu/amdgpu/driver-misc.html) define that scope. Layered/shared readings are never summed into host totals.

### Bounds and freshness

- One on-demand daemon worker attempts collection at most every 30 seconds. Concurrent HTTP readers receive the shared snapshot. Missing initial readings retry after two seconds; normal browser refresh will use 30 seconds and pause in hidden/minimised views.
- One scan attempts at most 4,096 directory entries, 2,048 selected attribute reads and one second of work between kernel operations. Each directory is capped at 512 entries; each group returns at most 32 rows. Known omissions, scan limits, unreadable attributes and failed groups remain explicit.
- Attribute reads have a 256-byte bound, reject escaping symlinks and nonregular entries, and use nonblocking/no-follow opens. A kernel driver can still block a sysfs read. The sole worker cannot multiply; HTTP reads continue returning an explicit stale snapshot after 90 seconds.
- Only the current snapshot is retained; sensor history is not fabricated. The backend selects and validates all response fields, rejects impossible or mismatched status/value pairs, applies the existing 256 KiB/two-second socket bound and shares an in-flight request. Successful cache deadlines use request-start plus 25 seconds; failure retries use completion plus two seconds.
- Empty exposed-hardware lists are valid and distinct from a disconnected helper or failed directory scan. Opaque IDs do not expose raw sysfs paths, boot IDs, serial numbers or MAC addresses.
