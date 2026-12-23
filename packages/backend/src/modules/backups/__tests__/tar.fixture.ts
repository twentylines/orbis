/** One extended header record: its own length, the key and the value. */
export const pax = (key: string, value: string) => {
  const record = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(record) + 1;
  while (String(length).length + Buffer.byteLength(record) !== length) length = String(length).length + Buffer.byteLength(record);
  return Buffer.from(`${length}${record}`);
};
