import { Slot } from '@radix-ui/react-slot';
import clsx from 'clsx';
import * as React from 'react';
import './skeleton.css';

type SkeletonElement = React.ElementRef<'span'>;
interface SkeletonProps extends React.ComponentPropsWithoutRef<'span'> {
  loading?: boolean;
  width?: string;
  height?: string;
}

type SkeletonComponentProps = SkeletonProps & { ref?: React.Ref<SkeletonElement> };

const Skeleton = ({ children, className, loading = true, width, height, style, ...props }: SkeletonComponentProps) => {
  if (!loading) return children;
  const Tag = React.isValidElement(children) ? Slot : 'span';
  return (
    <Tag
      aria-hidden
      className={clsx('rt-Skeleton', className)}
      data-inline-skeleton={React.isValidElement(children) ? undefined : true}
      tabIndex={-1}
      inert
      style={width || height ? { ...style, ...(width ? { width } : {}), ...(height ? { height } : {}) } : style}
      {...props}
    >
      {children}
    </Tag>
  );
};

export { Skeleton };
export type { SkeletonProps };
