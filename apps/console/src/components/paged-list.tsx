import type { ReactNode } from "react";
import { ApiError } from "../client/api.ts";
import type { usePagedList } from "../client/paging.ts";
import { LoadMore } from "./layout.tsx";
import { Empty, ErrorNotice, Loading, QueryFailure } from "./states.tsx";

/**
 * The states of a paged list. If a refresh fails, the rows that were loaded stay under the notice, because
 * they are still useful and one may hold state of its own. After a refusal they do not. The API says "not
 * found" to someone who is no longer a member.
 */
export function PagedList<T>({
  list,
  loading,
  what,
  empty,
  children,
}: {
  list: ReturnType<typeof usePagedList<T>>;
  loading: string;
  /** Completes "You do not have permission to see …". */
  what: string;
  empty: ReactNode;
  children: (items: readonly T[]) => ReactNode;
}) {
  const retry = () => void list.refetch();
  const refused =
    list.error instanceof ApiError &&
    (list.error.forbidden || list.error.notFound);
  if (list.isPending) return <Loading label={loading} />;
  if (list.isError && (!list.data || refused))
    return <QueryFailure error={list.error} what={what} onRetry={retry} />;
  return (
    <>
      {list.isError && !list.isFetchNextPageError && (
        <ErrorNotice error={list.error} onRetry={retry} />
      )}
      {list.items.length === 0 ? <Empty>{empty}</Empty> : children(list.items)}
      {list.isFetchNextPageError ? (
        // Where the button was, and trying again reads the page that failed.
        <ErrorNotice
          error={list.error}
          onRetry={() => void list.fetchNextPage()}
        />
      ) : (
        <LoadMore
          hasMore={list.hasNextPage}
          loading={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        />
      )}
    </>
  );
}
