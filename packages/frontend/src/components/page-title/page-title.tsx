import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';

export const PageTitle = () => {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const pathArray = pathname.substring(1).split('/');

  const renderBreadcrumbs = () => {
    return (
      <ol className="breadcrumb" aria-label="breadcrumbs">
        {pathArray.map((breadcrumb, index) => {
          const to = `/${pathArray.slice(0, index + 1).join('/')}`;

          return (
            <li key={breadcrumb} className={clsx('breadcrumb-item', { active: index === pathArray.length - 1 })}>
              <Link to={to}>{breadcrumb}</Link>
            </li>
          );
        })}
      </ol>
    );
  };

  const operation = pathArray.at(-1);
  const title = operation === 'create' ? 'Create an application' : (operation ?? t(`HEADER_${pathArray[0]?.toUpperCase().replace('-', '_')}`));

  return (
    <>
      {pathArray.length > 1 ? <div className="page-pretitle">{renderBreadcrumbs()}</div> : null}
      <h2 className="page-title mt-1">{title}</h2>
    </>
  );
};
