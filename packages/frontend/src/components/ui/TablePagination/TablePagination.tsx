import { IconChevronLeft, IconChevronRight, IconDots } from '@tabler/icons-react';
import clsx from 'clsx';
import { Button } from '@/components/ui/Button/Button';
import './TablePagination.css';

type TablePaginationProps = {
  totalPages: number;
  currentPage: number;
  delta?: number;
  onPageChange: (page: number) => void;
  onNext: () => void;
  onBack: () => void;
};

export const TablePagination = ({ totalPages, currentPage, delta = 2, onPageChange, onNext, onBack }: TablePaginationProps) => {
  const generatePages = () => {
    const pages = [];

    let start = Math.max(2, currentPage - delta);
    let end = Math.min(totalPages - 1, currentPage + delta);

    if (currentPage - delta <= 2) {
      start = 2;
      end = Math.min(totalPages - 1, delta * 2 + 3);
    }

    if (currentPage + delta >= totalPages - 1) {
      start = Math.max(2, totalPages - 1 - delta * 2 - 1);
      end = totalPages - 1;
    }

    for (let i = start; i <= end; i++) {
      pages.push(i);
    }

    if (start > 2) {
      pages.unshift('...');
    }
    if (end < totalPages - 1) {
      pages.push('...');
    }

    pages.unshift(1);
    if (totalPages > 1) {
      pages.push(totalPages);
    }

    return pages;
  };

  const pages = generatePages();

  return (
    <nav aria-label="pagination" className="m-0 ms-auto">
      <ul className="pagination">
        <li className="page-item">
          <Button
            aria-label="Go to previous page"
            aria-disabled={currentPage === 1}
            disabled={currentPage === 1}
            size="sm"
            variant="ghost"
            className="page-link cursor-pointer page-button"
            onClick={onBack}
          >
            <IconChevronLeft aria-hidden="true" />
          </Button>
        </li>
        {pages.map((page) => (
          <li key={page.toString()} className={clsx('page-item', { active: page === currentPage })}>
            {page === '...' ? (
              <span aria-hidden="true" className="px-1 d-flex align-items-center justify-content-center h-100 paginaton-link">
                <IconDots size={14} className="mx-1" />
              </span>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                data-state={page === currentPage ? 'active' : undefined}
                className="page-link cursor-pointer pagination-link page-button"
                onClick={(e) => {
                  e.preventDefault();
                  onPageChange(Number(page));
                }}
              >
                {page}
              </Button>
            )}
          </li>
        ))}
        <li className="page-item">
          <Button
            aria-label="Go to next page"
            aria-disabled={currentPage === totalPages}
            disabled={currentPage === totalPages}
            size="sm"
            variant="ghost"
            className="page-link cursor-pointer page-button"
            onClick={onNext}
          >
            <IconChevronRight aria-hidden="true" />
          </Button>
        </li>
      </ul>
    </nav>
  );
};
