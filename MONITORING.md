# Monitor

Open **Monitor → Usage** to find the apps using the most CPU or memory. A container can use more than 100% CPU when it runs on multiple cores. If the first reading is blank, wait for the next sample.

## Drive health

Open **Monitor → Drive health**, then select a drive. **Unavailable** means Orbis could not read its health. The drive may still be working normally.

- For SATA, SCSI and NVMe drives, check that the server has `smartmontools` installed. Self-tests appear only when the drive supports them.
- Some USB adapters and virtual machines hide SMART data. Check the drive on the physical host if the guest cannot see it.
- On Raspberry Pi, an SD card may report only its name and capacity. Some eMMC devices also report estimated wear.

## Temperatures, fans and GPUs

Orbis shows readings that Linux drivers expose to the host. Virtual machines often have no access to physical sensors. A missing value is different from a reading of zero.

## Disk and network history

Select a device and a time range to see averages and peaks for up to seven days. Gaps mean no samples were recorded. If current readings appear without history, check that [Orbis Host](HOST-SERVICE.md#upgrade-an-installed-helper) is up to date.

[Data sources, API and retention limits](docs/reference/monitoring.md)
