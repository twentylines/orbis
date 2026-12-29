const shapes = {
  memory: (
    <path d="M5 7h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zM7 10.500v3M11 10.500v3M15 10.500v3M7 17v2.500M12 17v2.500M17 17v2.500" />
  ),
  network: <path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3" />,
  drive: <path d="M7 5h10a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3zM4 14.500h16M16.500 16.800v.01" />,
  graphics: (
    <>
      <path d="M5 6h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM15 9.500h3M15 13.500h3M6 17v2.500" />
      <circle cx="9" cy="11.500" r="2.600" />
    </>
  ),
  fan: (
    <>
      <circle cx="12" cy="12" r="1.800" />
      <path d="M12 10.200c-2.600-2.200-2.400-6 .4-6.700 2.600-.5 3.700 2.700 1.100 7.500M13.700 12.700c3.200-1.200 6.400.9 5.600 3.700-.8 2.500-4.200 2-7-2.600M10.600 13.100c-.6 3.400-4 5.200-6 3.100-1.800-2 .4-4.600 5.700-4.500" />
    </>
  ),
};

export const Shape = ({ name, size = 26 }: { name: keyof typeof shapes; size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {shapes[name]}
  </svg>
);
