import type React from 'react';

interface IProps {
  children: React.ReactNode;
}

export const DataGrid: React.FC<IProps> = ({ children }) => (
  <div part="card" className="card">
    <div className="card-body">
      <div part="facts" className="datagrid">
        {children}
      </div>
    </div>
  </div>
);
