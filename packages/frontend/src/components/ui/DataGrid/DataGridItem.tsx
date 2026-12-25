import type React from 'react';

interface IProps {
  title: string;
  children: React.ReactNode;
}

export const DataGridItem: React.FC<IProps> = ({ children, title }) => (
  <div className="datagrid-item">
    <div part="facts.name" className="datagrid-title">
      {title}
    </div>
    <div part="facts.value" className="datagrid-content">
      {children}
    </div>
  </div>
);
