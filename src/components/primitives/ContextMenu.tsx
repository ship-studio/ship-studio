import {
  Children,
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type MouseEvent,
  type MouseEventHandler,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useDropdownNestedMenuRegistration } from './Dropdown';

interface ContextMenuPosition {
  align?: 'left' | 'right';
  x: number;
  y: number;
}

interface ContextMenuState {
  close: (immediate?: boolean) => void;
  openAt: (position: ContextMenuPosition) => void;
  position: ContextMenuPosition | null;
  isOpen: boolean;
}

const ContextMenuContext = createContext<ContextMenuState | null>(null);
const ContextMenuContentPosition = createContext<ContextMenuPosition | null>(null);

let activeContextMenu: { id: string; close: (immediate?: boolean) => void } | null = null;

const EDGE_GUTTER = 8;
const CONTEXT_MENU_EXIT_DURATION_MS = 150;

function useContextMenuContext(component: string): ContextMenuState {
  const context = useContext(ContextMenuContext);
  if (!context) {
    throw new Error(`${component} must be used inside ContextMenu`);
  }
  return context;
}

function clampPosition(value: number, size: number, viewportSize: number): number {
  return Math.max(EDGE_GUTTER, Math.min(value, viewportSize - size - EDGE_GUTTER));
}

export interface ContextMenuProps {
  children: ReactNode;
}

/** Native Ship Studio context-menu state and dismissal behavior. */
export function ContextMenu({ children }: ContextMenuProps) {
  const id = useId();
  const [menu, setMenu] = useState<{ position: ContextMenuPosition; isOpen: boolean } | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const position = menu?.position ?? null;
  const isOpen = menu?.isOpen ?? false;

  const close = useCallback(
    (immediate = false) => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }

      if (immediate) {
        setMenu(null);
      } else if (menu) {
        setMenu((current) => (current ? { ...current, isOpen: false } : current));
        closeTimerRef.current = setTimeout(() => {
          setMenu(null);
          closeTimerRef.current = null;
        }, CONTEXT_MENU_EXIT_DURATION_MS);
      }

      if (activeContextMenu?.id === id) activeContextMenu = null;
    },
    [id, menu]
  );

  const openAt = useCallback(
    (nextPosition: ContextMenuPosition) => {
      activeContextMenu?.close(true);
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      activeContextMenu = { id, close };
      setMenu({ position: nextPosition, isOpen: true });
    },
    [close, id]
  );

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
      if (activeContextMenu?.id === id) activeContextMenu = null;
    },
    [id]
  );

  useEffect(() => {
    if (!isOpen) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-context-menu-content]')) return;
      const trigger = target.closest<HTMLElement>('[data-context-menu-trigger]');
      // Let another open-on-click trigger synchronously dismiss this menu
      // before opening its own. Preserve right/Ctrl-click context-menu triggers.
      if (
        trigger &&
        (event.button === 2 ||
          (event.button === 0 &&
            (event.ctrlKey || trigger.hasAttribute('data-context-menu-open-on-click'))))
      )
        return;
      close();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [close, isOpen]);

  return (
    <ContextMenuContext.Provider value={{ close, openAt, position, isOpen }}>
      {children}
    </ContextMenuContext.Provider>
  );
}

interface ContextMenuTriggerProps extends HTMLAttributes<HTMLElement> {
  asChild?: boolean;
  children: ReactElement;
  openOnClick?: boolean;
  onContextMenu?: MouseEventHandler<HTMLElement>;
}

/** Attaches the context-menu gesture to the child without adding a wrapper node. */
export function ContextMenuTrigger({
  asChild = false,
  children,
  openOnClick = false,
  onClick,
  onContextMenu,
  ...props
}: ContextMenuTriggerProps) {
  const { openAt } = useContextMenuContext('ContextMenuTrigger');

  const openFromClick = (event: MouseEvent<HTMLElement>) => {
    if (event.defaultPrevented || !openOnClick) return;
    const rect = event.currentTarget.getBoundingClientRect();
    openAt({ align: 'right', x: rect.right, y: rect.bottom });
  };

  const handleContextMenu = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onContextMenu?.(event);
    openAt({ x: event.clientX, y: event.clientY });
  };

  if (asChild) {
    type TriggerChildProps = {
      onClick?: MouseEventHandler<HTMLElement>;
      onContextMenu?: MouseEventHandler<HTMLElement>;
      [key: string]: unknown;
    };
    const child = Children.only(children) as ReactElement<TriggerChildProps>;
    if (!isValidElement(child)) {
      throw new Error('ContextMenuTrigger with asChild requires a valid React element');
    }
    const childOnContextMenu = child.props.onContextMenu;
    const childOnClick = child.props.onClick;
    return cloneElement(child, {
      ...props,
      'data-context-menu-trigger': true,
      'data-context-menu-open-on-click': openOnClick || undefined,
      onClick: (event: MouseEvent<HTMLElement>) => {
        childOnClick?.(event);
        onClick?.(event);
        openFromClick(event);
      },
      onContextMenu: (event: MouseEvent<HTMLElement>) => {
        childOnContextMenu?.(event);
        handleContextMenu(event);
      },
    });
  }

  return createElement(
    'div',
    {
      ...props,
      'data-context-menu-trigger': true,
      'data-context-menu-open-on-click': openOnClick || undefined,
      onClick: (event: MouseEvent<HTMLElement>) => {
        onClick?.(event);
        openFromClick(event);
      },
      onContextMenu: handleContextMenu,
    },
    children
  );
}

export interface ContextMenuContentProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

/** Portaled menu surface with keyboard navigation and viewport-aware placement. */
export function ContextMenuContent({
  children,
  className,
  style,
  ...props
}: ContextMenuContentProps) {
  const { close, isOpen, position } = useContextMenuContext('ContextMenuContent');
  const menuRef = useRef<HTMLDivElement>(null);
  const registerNestedMenu = useDropdownNestedMenuRegistration();
  const [menuPosition, setMenuPosition] = useState<ContextMenuPosition | null>(null);

  useEffect(() => {
    if (!position || !registerNestedMenu || !menuRef.current) return;
    return registerNestedMenu(menuRef);
  }, [position, registerNestedMenu]);

  const reposition = useCallback(() => {
    if (!position || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const x = position.align === 'right' ? position.x - rect.width : position.x;
    setMenuPosition({
      x: clampPosition(x, rect.width, window.innerWidth),
      y: clampPosition(position.y, rect.height, window.innerHeight),
    });
  }, [position]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    reposition();
  }, [isOpen, reposition]);

  useEffect(() => {
    if (!isOpen) return;
    window.addEventListener('resize', reposition);
    return () => window.removeEventListener('resize', reposition);
  }, [isOpen, reposition]);

  useEffect(() => {
    if (!isOpen) return;
    menuRef.current
      ?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
      ?.focus();
  }, [isOpen]);

  if (!position) return null;

  const menuItems = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])'
      ) ?? []
    );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }

    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = menuItems();
    if (items.length === 0) return;
    event.preventDefault();
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (currentIndex + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const positionStyle: CSSProperties = {
    left: menuPosition?.x ?? position.x,
    top: menuPosition?.y ?? position.y,
  };

  return createPortal(
    <div
      {...props}
      ref={menuRef}
      className={['ss-context-menu', className].filter(Boolean).join(' ')}
      data-context-menu-content
      data-state={isOpen ? 'open' : 'closed'}
      role="menu"
      style={{ ...positionStyle, ...style }}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <ContextMenuContentPosition.Provider value={menuPosition}>
        {children}
      </ContextMenuContentPosition.Provider>
    </div>,
    document.body
  );
}

export interface ContextMenuSubmenuProps {
  label: ReactNode;
  children: ReactNode;
  'aria-label'?: string;
  disabled?: boolean;
}

/** Side submenu that shares the parent menu's dismissal and item selection lifecycle. */
export function ContextMenuSubmenu({
  label,
  children,
  'aria-label': ariaLabel,
  disabled = false,
}: ContextMenuSubmenuProps) {
  const { isOpen: parentIsOpen } = useContextMenuContext('ContextMenuSubmenu');
  const parentPosition = useContext(ContextMenuContentPosition);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shouldFocusFirstRef = useRef(false);
  const [isOpen, setIsOpen] = useState(false);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  const scheduleClose = () => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      if (!menuRef.current?.contains(document.activeElement)) closeSubmenu();
    }, 180);
  };
  const closeSubmenu = (returnFocus = false) => {
    clearCloseTimer();
    setIsOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };
  const openSubmenu = (focusFirst = false) => {
    if (disabled) return;
    clearCloseTimer();
    shouldFocusFirstRef.current ||= focusFirst;
    setIsOpen(true);
  };

  const focusFirstItem = () => {
    menuRef.current
      ?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')
      ?.focus();
  };

  const reposition = useCallback(() => {
    if (!triggerRef.current || !menuRef.current) return;
    const triggerRect = triggerRef.current.getBoundingClientRect();
    const menuRect = menuRef.current.getBoundingClientRect();
    const right = triggerRect.right;
    const left =
      right + menuRect.width <= window.innerWidth - EDGE_GUTTER
        ? right - EDGE_GUTTER
        : triggerRect.left - menuRect.width + EDGE_GUTTER;
    menuRef.current.style.left = `${clampPosition(left, menuRect.width, window.innerWidth)}px`;
    menuRef.current.style.top = `${clampPosition(triggerRect.top, menuRect.height, window.innerHeight)}px`;
  }, []);

  useLayoutEffect(() => {
    if (!isOpen || !parentPosition) return;
    reposition();
    if (shouldFocusFirstRef.current) {
      shouldFocusFirstRef.current = false;
      focusFirstItem();
    }
  }, [isOpen, parentPosition, reposition]);

  useEffect(() => {
    if (!isOpen) return;
    window.addEventListener('resize', reposition);
    return () => window.removeEventListener('resize', reposition);
  }, [isOpen, reposition]);

  useEffect(() => () => clearCloseTimer(), []);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      closeSubmenu(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.stopPropagation();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])'
      ) ?? []
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
    items[next]?.scrollIntoView?.({ block: 'nearest' });
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        tabIndex={-1}
        className="ss-context-menu__item ss-context-menu__submenu-trigger"
        onMouseEnter={() => openSubmenu()}
        onMouseLeave={scheduleClose}
        onClick={() => (isOpen ? focusFirstItem() : openSubmenu(true))}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') {
            event.preventDefault();
            if (isOpen) focusFirstItem();
            else openSubmenu(true);
          }
        }}
      >
        <span className="ss-context-menu__submenu-label">{label}</span>
        <span className="ss-context-menu__submenu-arrow" aria-hidden="true">
          ›
        </span>
      </button>
      {isOpen &&
        parentIsOpen &&
        createPortal(
          <div
            ref={menuRef}
            className="ss-context-menu ss-context-menu__submenu"
            data-context-menu-content
            data-state="open"
            role="menu"
            aria-label={ariaLabel}
            onMouseEnter={clearCloseTimer}
            onMouseLeave={scheduleClose}
            onKeyDown={handleKeyDown}
          >
            {children}
          </div>,
          document.body
        )}
    </>
  );
}

export interface ContextMenuItemProps extends Omit<HTMLAttributes<HTMLButtonElement>, 'onSelect'> {
  children: ReactNode;
  disabled?: boolean;
  inset?: boolean;
  onSelect?: () => void;
  variant?: 'default' | 'destructive';
}

export function ContextMenuItem({
  children,
  className,
  disabled = false,
  inset = false,
  onClick,
  onSelect,
  variant = 'default',
  ...props
}: ContextMenuItemProps) {
  const { close } = useContextMenuContext('ContextMenuItem');

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (disabled) return;
    onClick?.(event);
    if (event.defaultPrevented) return;
    onSelect?.();
    close();
  };

  return (
    <button
      {...props}
      type="button"
      role="menuitem"
      aria-disabled={disabled || undefined}
      className={[
        'ss-context-menu__item',
        variant === 'destructive' ? 'is-destructive' : '',
        inset ? 'is-inset' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      disabled={disabled}
      onClick={handleClick}
      tabIndex={-1}
    >
      {children}
    </button>
  );
}

export function ContextMenuSeparator({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...props}
      className={['ss-context-menu__separator', className].filter(Boolean).join(' ')}
      role="separator"
    />
  );
}

export function ContextMenuGroup({ children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props}>{children}</div>;
}

export function ContextMenuLabel({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...props} className={['ss-context-menu__label', className].filter(Boolean).join(' ')}>
      {children}
    </div>
  );
}

export function ContextMenuShortcut({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span {...props} className={['ss-context-menu__shortcut', className].filter(Boolean).join(' ')}>
      {children}
    </span>
  );
}
