import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { goToPage, renderDocumentWith } from './base.js';

type ViewerProps = {
  documentId: string;
  documentUrl: string;
  workerSrc: string;
  page?: number;
  onPageChange?: (page: number) => void;
};

export const Viewer: React.FC<ViewerProps> = (props: ViewerProps) => {
  const viewerContainer = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  useEffect(() => {
    const container = viewerContainer.current;
    if (!container) return;
    return renderDocumentWith(props.workerSrc, {
      page: latest.current.page,
      onPageChange: (page) => { latest.current.onPageChange?.(page); },
    })(container);
  }, [props.workerSrc, props.documentUrl, props.documentId]);

  useEffect(() => {
    const container = viewerContainer.current;
    if (!container || props.page === undefined) return;
    goToPage(container)(props.page);
  }, [props.page]);

  return <div
    ref={viewerContainer}
    className="viewer-container"
    id={props.documentId}
    data-document-url={props.documentUrl}
  />;
};
