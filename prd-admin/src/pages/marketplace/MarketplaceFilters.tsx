import { getCategoryFilterOptions } from '@/lib/marketplaceTypes';

interface Props {
  category: string;
  onCategoryChange: (category: string) => void;
  categoryTourAnchor?: boolean;
  roles: Array<[string, string]>;
  role: string;
  onRoleChange: (role: string) => void;
  tags: Array<{ tag: string; count: number }>;
  tag: string;
  onTagChange: (tag: string) => void;
}

/**
 * 桌面左栏与手机筛选弹层共用，分类与角色仍由原有注册表/接口提供。
 * 内容类型决定看哪一类，用整行；角色和标签只是缩小范围，用小标签，再点一次就取消，不放「不限」。
 */
export function MarketplaceFilters({ category, onCategoryChange, categoryTourAnchor = true, roles, role, onRoleChange, tags, tag, onTagChange }: Props) {
  return (
    <div className="marketplace-filters" aria-label="市场筛选">
      <fieldset data-tour-id={categoryTourAnchor ? 'marketplace-category-tabs' : undefined} className="side-nav">
        <legend className="sr-only">内容类型</legend>
        {getCategoryFilterOptions().filter(option => option.key !== 'all').map(({ key, label, icon: Icon }) => (
          <button key={key} type="button" aria-pressed={category === key} data-active={category === key}
            className="side-nav-item" onClick={() => onCategoryChange(key)}>
            {Icon && <Icon size={15} />}<span>{label}</span>
          </button>
        ))}
      </fieldset>
      {category === 'skill' && roles.length > 0 && (
        <fieldset data-tour-id="marketplace-role-row">
          <legend>适用角色</legend>
          <div className="marketplace-filter-chips">
            {roles.map(([key, label]) => (
              <button key={key} type="button" aria-pressed={role === key} className="filter-chip" onClick={() => onRoleChange(role === key ? '' : key)}>{label}</button>
            ))}
          </div>
        </fieldset>
      )}
      {category === 'skill' && tags.length > 0 && (
        <fieldset data-tour-id="marketplace-tag-filters">
          <legend>标签</legend>
          <div className="marketplace-filter-chips">
            {tags.map(({ tag: value, count }) => (
              <button key={value} type="button" aria-pressed={tag === value} className="filter-chip" onClick={() => onTagChange(tag === value ? '' : value)}>
                <span>{value}</span><span className="text-token-muted">{count}</span>
              </button>
            ))}
          </div>
        </fieldset>
      )}
    </div>
  );
}
