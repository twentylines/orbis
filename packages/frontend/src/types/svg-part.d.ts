import 'react';

declare module 'react' {
  // biome-ignore lint/correctness/noUnusedVariables: A merged declaration must repeat the type parameter.
  interface SVGAttributes<T> {
    part?: string;
  }
}
