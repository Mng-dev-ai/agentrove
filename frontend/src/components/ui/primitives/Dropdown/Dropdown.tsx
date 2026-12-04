import {
  memo,
  ReactElement,
  ReactNode,
  useEffect,
  useState,
  useRef,
  KeyboardEvent,
  ComponentType,
  SVGProps,
} from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import clsx from 'clsx';
import { useDropdown } from '@/hooks/useDropdown';
import { usePanelFit, usePanelInlineShift } from '@/hooks/usePanelFit';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useIsSplitMode } from '@/hooks/useIsSplitMode';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import { SelectItem } from '@/components/ui/primitives/SelectItem/SelectItem';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import { fuzzySearch } from '@/utils/fuzzySearch';
import { stateClasses } from '@/config/stateClasses';
import styles from './Dropdown.module.scss';

export type DropdownItemType<T> =
  | { type: 'item'; data: T }
  | { type: 'header'; label: string }
  | { type: 'divider' };

export type DropdownPosition = 'top' | 'bottom' | 'auto';

export interface DropdownProps<T> {
  value: T;
  items: readonly T[] | readonly DropdownItemType<T>[];
  getItemKey: (item: T) => string;
  getItemLabel: (item: T) => string;
  getItemShortLabel?: (item: T) => string;
  // Kept whole after the label, which truncates first
  triggerSuffix?: string;
  onSelect: (item: T) => void;
  // Hovered or focused item, e.g. to preview it before the pick
  onItemHighlight?: (item: T) => void;
  // Several items can read as selected; defaults to the item matching value
  isItemSelected?: (item: T) => boolean;
  // A pick leaves the panel open, for picks that toggle membership
  keepOpenOnSelect?: boolean;
  renderItem?: (item: T, isSelected: boolean) => ReactNode;
  leftIcon?: ComponentType<SVGProps<SVGSVGElement>>;
  // Rendered in place of leftIcon when the trigger needs more than one icon
  triggerIcon?: ReactNode;
  // CSS width for the panel (e.g. '10rem'), not a class name
  width?: string;
  // CSS max-height for the panel; the option list scrolls within it
  maxHeight?: string;
  itemClassName?: string;
  dropdownPosition?: DropdownPosition;
  disabled?: boolean;
  // leftIcon stands in for the label in split panes
  compact?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  // 'background' marks a selected row by its background alone
  selectionStyle?: 'check' | 'accent' | 'background';
  renderHeader?: () => ReactNode;
  renderFooter?: () => ReactNode;
  // Popover only: called while the list's end is in view, until isLoadingMore turns true
  onEndReached?: () => void;
  isLoadingMore?: boolean;
  onOpenChange?: (isOpen: boolean) => void;
  // 'pill' is the New thread modal's footer control (icon always shown, no chevron);
  // 'field' is a full-width bordered control matching Select in forms.
  triggerVariant?: 'default' | 'text' | 'pill' | 'field';
  // Show leftIcon beside the label at every width, not only in compact mode
  iconWithLabel?: boolean;
  dropdownAlign?: 'left' | 'right';
  ariaLabel?: string;
  // Renders only the option list, in place of trigger and panel; called after each pick
  onInlineSelect?: () => void;
}

const isGroupedItems = <T,>(
  items: readonly T[] | readonly DropdownItemType<T>[],
): items is readonly DropdownItemType<T>[] => {
  return (
    items.length > 0 && typeof items[0] === 'object' && items[0] !== null && 'type' in items[0]
  );
};

function filterItems<T>(itemsToFilter: readonly T[], searchQuery: string): T[] {
  if (!searchQuery.trim()) return itemsToFilter as T[];
  const isStringItems = itemsToFilter.length > 0 && typeof itemsToFilter[0] === 'string';
  return fuzzySearch(searchQuery, [...itemsToFilter], {
    keys: isStringItems ? undefined : ['name', 'label'],
    limit: 50,
  });
}

function getFilteredGroupedItems<T>(
  items: readonly DropdownItemType<T>[],
  searchQuery: string,
): DropdownItemType<T>[] {
  if (!searchQuery.trim()) return [...items];

  // Search results render flat: a header survives only when its group has matches,
  // headerless groups keep their matches, and dividers drop.
  const result: DropdownItemType<T>[] = [];
  let currentHeader: string | null = null;
  const pendingItems: T[] = [];

  const flushGroup = () => {
    if (pendingItems.length === 0) return;
    const filtered = filterItems(pendingItems, searchQuery);
    if (filtered.length > 0) {
      if (currentHeader) result.push({ type: 'header', label: currentHeader });
      filtered.forEach((data) => result.push({ type: 'item', data }));
    }
    pendingItems.length = 0;
  };

  for (const item of items) {
    if (item.type === 'item') {
      pendingItems.push(item.data);
    } else {
      flushGroup();
      currentHeader = item.type === 'header' ? item.label : null;
    }
  }
  flushGroup();

  return result;
}

// Code points of a pill label that never wrap, so the shrinking trigger keeps about
// five characters plus the ellipsis (see .trigger-label-head)
const PILL_LABEL_HEAD_LENGTH = 7;

// Wraps flat items into the grouped format so both branches share one render path
function normalizeToGrouped<T>(
  items: readonly T[] | readonly DropdownItemType<T>[],
  searchQuery: string,
): DropdownItemType<T>[] {
  if (isGroupedItems(items)) {
    return getFilteredGroupedItems(items, searchQuery);
  }
  const filtered = filterItems(items as readonly T[], searchQuery);
  return filtered.map((data) => ({ type: 'item', data }));
}

const TRIGGER_CLASSES = {
  default: styles.trigger,
  text: styles['trigger-text'],
  pill: styles['trigger-pill'],
  field: styles['trigger-field'],
};

type DropdownOptionsProps<T> = Pick<
  DropdownProps<T>,
  | 'value'
  | 'isItemSelected'
  | 'items'
  | 'getItemKey'
  | 'getItemLabel'
  | 'renderItem'
  | 'itemClassName'
  | 'searchable'
  | 'searchPlaceholder'
  | 'selectionStyle'
  | 'renderHeader'
  | 'renderFooter'
  | 'onEndReached'
  | 'isLoadingMore'
  | 'onItemHighlight'
> & {
  onPick: (item: T) => void;
};

function DropdownOptions<T>({
  value,
  isItemSelected,
  items,
  getItemKey,
  getItemLabel,
  renderItem,
  itemClassName,
  searchable = false,
  searchPlaceholder = 'Search...',
  selectionStyle = 'check',
  renderHeader,
  renderFooter,
  onEndReached,
  isLoadingMore = false,
  onItemHighlight,
  onPick,
}: DropdownOptionsProps<T>) {
  const [searchQuery, setSearchQuery] = useState('');
  const isMobile = useIsMobile();
  const itemsRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // An empty query lets Escape through to useDropdown, which closes the panel.
  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
    } else if (event.key === 'Escape' && searchQuery) {
      event.preventDefault();
      setSearchQuery('');
    }
  };

  const displayItems = normalizeToGrouped(items, searchQuery);

  // A new observer reports the current intersection at once, so recreating it after each
  // page keeps loading while the end stays in view (short pages, a narrow filter).
  useEffect(() => {
    if (!onEndReached || isLoadingMore || !itemsRef.current || !endRef.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) onEndReached();
      },
      { root: itemsRef.current, rootMargin: '0px 0px 25% 0px' },
    );
    observer.observe(endRef.current);
    return () => observer.disconnect();
  }, [onEndReached, isLoadingMore, displayItems.length]);

  return (
    <>
      {renderHeader?.()}
      {searchable && (
        <div className={styles['search-underline']}>
          <Search className={styles['search-icon']} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder={searchPlaceholder}
            autoFocus={!isMobile}
            className={styles['search-underline-input']}
          />
          {searchQuery && (
            <Button
              type="button"
              onClick={() => setSearchQuery('')}
              variant="unstyled"
              aria-label="Clear search"
              className={styles['search-underline-clear']}
            >
              <X />
            </Button>
          )}
        </div>
      )}
      <div ref={itemsRef} className={styles.items}>
        {displayItems.map((entry, index) => {
          if (entry.type === 'divider') {
            return <div key={`divider-${index}`} role="separator" className={styles.divider} />;
          }
          if (entry.type === 'header') {
            return (
              <div
                key={`header-${entry.label}`}
                className={clsx(
                  styles['group-header'],
                  index !== 0 && styles['group-header--divided'],
                )}
              >
                {entry.label}
              </div>
            );
          }

          const item = entry.data;
          const isSelected = isItemSelected
            ? isItemSelected(item)
            : getItemKey(item) === getItemKey(value);
          return (
            <SelectItem
              key={getItemKey(item)}
              isSelected={isSelected}
              role="option"
              onSelect={() => onPick(item)}
              onHighlight={onItemHighlight && (() => onItemHighlight(item))}
              className={clsx(
                styles['item-row'],
                selectionStyle === 'accent' && styles['item-row--accent'],
              )}
            >
              {selectionStyle === 'check' && (
                <Check
                  className={clsx(
                    styles['item-check'],
                    isSelected && styles['item-check--selected'],
                  )}
                />
              )}
              {selectionStyle === 'accent' && isSelected && (
                <div className={styles['item-accent']} />
              )}
              <div className={clsx(styles['item-content'], itemClassName)}>
                {renderItem ? (
                  renderItem(item, isSelected)
                ) : (
                  <FloatingTooltip content={getItemLabel(item)} className={styles['item-content']}>
                    <span
                      className={clsx(
                        styles['item-label'],
                        isSelected && styles['item-label--selected'],
                      )}
                    >
                      {getItemLabel(item)}
                    </span>
                  </FloatingTooltip>
                )}
              </div>
            </SelectItem>
          );
        })}
        {isLoadingMore && (
          <div role="status" className={styles['items-loading']}>
            <Spinner size="xs" />
            Loading…
          </div>
        )}
        {onEndReached && <div ref={endRef} />}
      </div>
      {renderFooter?.()}
    </>
  );
}

function DropdownPopover<T>(props: DropdownProps<T>) {
  const {
    value,
    getItemLabel,
    getItemShortLabel,
    triggerSuffix,
    onSelect,
    leftIcon: LeftIcon,
    triggerIcon,
    keepOpenOnSelect = false,
    width = '10rem',
    maxHeight,
    dropdownPosition = 'bottom',
    disabled = false,
    compact = false,
    onOpenChange,
    triggerVariant = 'default',
    iconWithLabel = false,
    dropdownAlign = 'left',
    ariaLabel,
  } = props;
  const { isOpen, dropdownRef, setIsOpen } = useDropdown();
  const panelRef = useRef<HTMLDivElement>(null);
  const fit = usePanelFit(dropdownRef, panelRef, isOpen && !disabled, dropdownPosition === 'auto');
  const panelTransform = usePanelInlineShift(panelRef, isOpen && !disabled);
  const panelSide = dropdownPosition === 'auto' ? (fit?.side ?? 'bottom') : dropdownPosition;
  // usePanelFit measures the panel under maxHeight, so its cap is always the tighter one
  const panelMaxHeight = fit?.maxHeight ?? maxHeight;
  const isSplitMode = useIsSplitMode();

  useEffect(() => {
    onOpenChange?.(isOpen);
  }, [isOpen, onOpenChange]);

  const iconOnly = compact && !!LeftIcon && isSplitMode;
  const triggerLabel = getItemShortLabel ? getItemShortLabel(value) : getItemLabel(value);
  const triggerLabelChars = Array.from(triggerLabel);

  return (
    <div className={styles.dropdown} ref={dropdownRef}>
      <Button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        disabled={disabled}
        variant="unstyled"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label={
          ariaLabel && `${ariaLabel}: ${triggerLabel}${triggerSuffix ? ` ${triggerSuffix}` : ''}`
        }
        className={clsx(TRIGGER_CLASSES[triggerVariant], isOpen && !disabled && stateClasses.OPEN)}
      >
        {triggerIcon}
        {!triggerIcon &&
          LeftIcon &&
          (triggerVariant === 'text' ? iconOnly || iconWithLabel : true) && (
            <LeftIcon
              className={clsx(
                styles['trigger-icon'],
                triggerVariant === 'default' &&
                  !iconOnly &&
                  !iconWithLabel &&
                  styles['trigger-icon--responsive'],
              )}
            />
          )}
        {/* Visibility lives on the tooltip wrapper (the flex item) so a hidden label doesn't
            leave a zero-width slot that still consumes the trigger's gap. */}
        <FloatingTooltip
          content={isOpen ? '' : triggerLabel}
          className={clsx(styles['label-slot'], iconOnly && styles['label-slot--hidden'])}
        >
          <span className={styles['trigger-label']}>
            {triggerVariant === 'pill' ? (
              <>
                <span className={styles['trigger-label-head']}>
                  {triggerLabelChars.slice(0, PILL_LABEL_HEAD_LENGTH).join('')}
                </span>
                {triggerLabelChars.slice(PILL_LABEL_HEAD_LENGTH).join('')}
              </>
            ) : (
              triggerLabel
            )}
          </span>
        </FloatingTooltip>
        {triggerSuffix && <span className={styles['trigger-suffix']}>{triggerSuffix}</span>}
        {triggerVariant !== 'text' && triggerVariant !== 'pill' && !disabled && (
          <ChevronDown className={clsx(styles.chevron, isOpen && stateClasses.OPEN)} />
        )}
      </Button>

      {isOpen && !disabled && (
        <div
          ref={panelRef}
          role="listbox"
          style={{
            width,
            maxHeight: panelMaxHeight,
            transform: panelTransform,
          }}
          className={clsx(
            styles.panel,
            styles[`panel--${panelSide}`],
            styles[`panel--${dropdownAlign}`],
            panelMaxHeight !== undefined && styles['panel--capped'],
          )}
        >
          <DropdownOptions
            {...props}
            onPick={(item) => {
              onSelect(item);
              if (!keepOpenOnSelect) setIsOpen(false);
            }}
          />
        </div>
      )}
    </div>
  );
}

const Dropdown = memo(function Dropdown<T>(props: DropdownProps<T>) {
  const { onInlineSelect, onSelect, ariaLabel } = props;
  if (!onInlineSelect) return <DropdownPopover {...props} />;
  return (
    <div role="listbox" aria-label={ariaLabel} data-inline-options className={styles.inline}>
      <DropdownOptions
        {...props}
        selectionStyle="check"
        onEndReached={undefined}
        onPick={(item) => {
          onSelect(item);
          onInlineSelect();
        }}
      />
    </div>
  );
}) as <T>(props: DropdownProps<T>) => ReactElement;

export { Dropdown };
