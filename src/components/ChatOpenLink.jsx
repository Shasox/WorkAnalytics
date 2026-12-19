import { isSameChatTarget, useLastOpenedChat } from '../lib/chatOpenTracker';

/**
 * Ссылка на чат Saby: последний открытый чат выделяется классом
 * `is-last-opened-chat` (без текстовых тегов и звёздочек).
 */
export default function ChatOpenLink({
  href,
  children,
  className = '',
  title,
  ...rest
}) {
  const lastOpened = useLastOpenedChat();
  const isLast = isSameChatTarget(href, lastOpened);
  const mergedTitle = isLast
    ? `${title ? `${title} · ` : ''}Открыт последним`
    : title;
  const classes = [className, isLast ? 'is-last-opened-chat' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <a href={href} className={classes} title={mergedTitle} {...rest}>
      {children}
    </a>
  );
}
