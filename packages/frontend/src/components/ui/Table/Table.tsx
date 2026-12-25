import clsx from 'clsx';
import * as React from 'react';

const HeadContext = React.createContext(false);

const Table = ({ className, ...props }: React.ComponentProps<'table'>) => (
  <div className="table-responsive">
    <table part="table" className={clsx('table table-vcenter card-table', className)} {...props} />
  </div>
);

const TableHeader = ({ className, ...props }: React.ComponentProps<'thead'>) => (
  <HeadContext value={true}>
    <thead part="table.head" className={className} {...props} />
  </HeadContext>
);

const TableBody = ({ className, ...props }: React.ComponentProps<'tbody'>) => <tbody className={clsx('table-tbody', className)} {...props} />;

const TableRow = ({ className, ...props }: React.ComponentProps<'tr'>) => (
  <tr {...(React.useContext(HeadContext) ? undefined : { part: 'row' })} className={className} {...props} />
);

const TableHead = ({ className, ...props }: React.ComponentProps<'th'>) => <th part="table.cell" className={className} {...props} />;

const TableCell = ({ className, ...props }: React.ComponentProps<'td'>) => <td part="table.cell" className={className} {...props} />;

export { Table, TableHeader, TableBody, TableHead, TableRow, TableCell };
