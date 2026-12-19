import { isSameChatTarget, useLastOpenedChat } from '../lib/chatOpenTracker';

/**
 * Ссылка на чат Saby с пометкой «открыт последним».
 * compact — короткая звёздочка для плотных таблиц/чипов, иначе текстовая плашка.
 */
export default function ChatOpenLink({
  href,
  children,
  className = '',
  mark = 'text',
  title,
  ...rest
}) {
  const lastOpened = useLastOpenedChat();
  const isLast = isSameChatTarget(href, lastOpened);
  const mergedTitle = isLast
    ? `${title ? `${title} · ` : ''}Открыт последним`
    : title;
  const classes = [
    className,
    isLast ? 'is-last-opened-chat' : '',
    mark === 'compact' ? 'chat-open-link-compact' : '',
  ].filter(Boolean).join(' ');
  return (
    <a href={href} className={classes} title={mergedTitle} {...rest}>
      {children}
      {isLast ? (
        mark === 'compact' ? (
          <span className="chat-last-open-mark" aria-label="Открыт последним" title="Открыт последним">★</span>
        ) : (
          <span className="chat-last-open-tag">открыт последним</span>
        )
      ) : null}
    </a>
  );
}
