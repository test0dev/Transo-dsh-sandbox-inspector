/** Allowed-mount directory browser with breadcrumb navigation, inline image/CSV/JSON previews, and raw download. */
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import type { FileReadResponse, FilesListResponse, SandboxLeaseSnapshot } from '../shared/protocol.ts'
import { inspectorApi } from './api.ts'
import {
  delimitedSeparator,
  formatBytes,
  isImageFile,
  isJsonFile,
  parseDelimitedTable,
  shortId,
} from './format.ts'
import {
  IconCheck,
  IconChevronUp,
  IconCopy,
  IconDownload,
  IconFile,
  IconFolder,
  IconRefresh,
  IconSearch,
} from './icons.tsx'

export interface FilesViewProps {
  readonly lease: SandboxLeaseSnapshot
  readonly availableSids: readonly string[]
  readonly requestedDir?: string | undefined
  readonly requestedFile?: string | undefined
}

export function FilesView({ lease, availableSids, requestedDir, requestedFile }: FilesViewProps): ReactNode {
  const filterId = useId()
  const rootSelectId = useId()
  const [currentPath, setCurrentPath] = useState<string | undefined>()
  const [listing, setListing] = useState<FilesListResponse | undefined>()
  const [selectedFile, setSelectedFile] = useState<string | undefined>()
  const [fileContent, setFileContent] = useState<FileReadResponse | undefined>()
  const [tailBytes, setTailBytes] = useState<number>(65_536)
  const [wrapLines, setWrapLines] = useState(true)
  const [structuredMode, setStructuredMode] = useState(true)
  const [imageNonce, setImageNonce] = useState(0)
  const [imageLoadError, setImageLoadError] = useState(false)
  const [nameFilter, setNameFilter] = useState('')
  const [loadingList, setLoadingList] = useState(false)
  const [loadingFile, setLoadingFile] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [copied, setCopied] = useState(false)

  const loadDir = useCallback(async (targetPath?: string) => {
    setLoadingList(true)
    setError(undefined)
    try {
      const res = await inspectorApi.listFiles(targetPath)
      setListing(res)
      if (res.active && res.path) setCurrentPath(res.path)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoadingList(false)
    }
  }, [])

  const loadFile = useCallback(async (filePath: string, bytes = tailBytes) => {
    setSelectedFile(filePath)
    setError(undefined)
    setStructuredMode(true)
    if (isImageFile(filePath)) {
      setFileContent(undefined)
      setLoadingFile(false)
      setImageLoadError(false)
      setImageNonce(n => n + 1)
      return
    }
    setLoadingFile(true)
    try {
      const res = await inspectorApi.readFile(filePath, bytes)
      setFileContent(res)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setFileContent(undefined)
    } finally {
      setLoadingFile(false)
    }
  }, [tailBytes])

  useEffect(() => {
    if (requestedFile) {
      const idx = requestedFile.lastIndexOf('/')
      const parent = idx > 0 ? requestedFile.slice(0, idx) : undefined
      if (parent) void loadDir(parent)
      void loadFile(requestedFile)
      return
    }
    if (requestedDir) {
      void loadDir(requestedDir)
      return
    }
    const defaultTarget = availableSids[0] && lease.mounts?.user
      ? `${lease.mounts.user}/sessions/${availableSids[0]}`
      : lease.mounts?.user
    void loadDir(defaultTarget)
  }, [requestedDir, requestedFile, lease.mounts?.user, loadDir, loadFile])

  const mounts = listing?.mounts ?? lease.mounts
  const allowedRoots = useMemo(
    () => (mounts ? [mounts.user, mounts.shared, mounts.lake, mounts.skill_data] : []),
    [mounts],
  )

  const parentPath = useMemo(() => {
    if (!currentPath || allowedRoots.includes(currentPath)) return undefined
    const idx = currentPath.lastIndexOf('/')
    return idx > 0 ? currentPath.slice(0, idx) : undefined
  }, [currentPath, allowedRoots])

  const breadcrumbs = useMemo(() => {
    if (!currentPath) return []
    const root = allowedRoots.find(r => currentPath === r || currentPath.startsWith(r + '/'))
    if (!root) return [{ label: currentPath, path: currentPath }]
    const tail = currentPath.slice(root.length).split('/').filter(Boolean)
    const items = [{ label: root, path: root }]
    let acc = root
    for (const seg of tail) {
      acc = `${acc}/${seg}`
      items.push({ label: seg, path: acc })
    }
    return items
  }, [currentPath, allowedRoots])

  const filteredEntries = useMemo(() => {
    const entries = listing?.entries ?? []
    const q = nameFilter.trim().toLowerCase()
    if (!q) return entries
    return entries.filter(e => e.name.toLowerCase().includes(q))
  }, [listing?.entries, nameFilter])

  const selectedIsImage = selectedFile ? isImageFile(selectedFile) : false
  const selectedIsJson = selectedFile ? isJsonFile(selectedFile) : false
  const selectedDelim = selectedFile ? delimitedSeparator(selectedFile) : undefined

  const parsedTable = useMemo(() => {
    if (!selectedDelim || !fileContent?.content) return undefined
    const parsed = parseDelimitedTable(fileContent.content, selectedDelim, 100)
    return parsed.headers.length > 0 ? parsed : undefined
  }, [selectedDelim, fileContent?.content])

  const prettyJson = useMemo(() => {
    if (!selectedIsJson || !fileContent?.content) return undefined
    try {
      return JSON.stringify(JSON.parse(fileContent.content), null, 2)
    } catch (_error) {
      return undefined
    }
  }, [selectedIsJson, fileContent?.content])

  const imagePreviewSrc = useMemo(() => {
    if (!selectedFile || !selectedIsImage) return undefined
    return `${inspectorApi.rawFileUrl(selectedFile, false)}&_r=${String(imageNonce)}`
  }, [selectedFile, selectedIsImage, imageNonce])

  const selectedFileName = useMemo(() => {
    if (!selectedFile) return undefined
    const idx = selectedFile.lastIndexOf('/')
    return idx >= 0 ? selectedFile.slice(idx + 1) : selectedFile
  }, [selectedFile])

  async function copyContent(): Promise<void> {
    if (!fileContent) return
    const payload = selectedIsJson && structuredMode && prettyJson ? prettyJson : fileContent.content
    try {
      await navigator.clipboard.writeText(payload)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch (_error) {
      /* Ignore clipboard refusal. */
    }
  }

  return (
    <div className="tsi-split">
      <div className="tsi-pane-left">
        <div className="tsi-filter-bar">
          <div className="tsi-search-row">
            {mounts ? (
              <>
                <label htmlFor={rootSelectId} className="tsi-sr-only">快速跳转目录</label>
                <select
                  id={rootSelectId}
                  className="tsi-select tsi-mono"
                  style={{ flex: 1, minWidth: 0 }}
                  value={currentPath ?? mounts.user}
                  onChange={e => { void loadDir(e.target.value) }}
                >
                  <option value={mounts.user}>user ({mounts.user})</option>
                  {availableSids.map(sid => (
                    <option key={sid} value={`${mounts.user}/sessions/${sid}`}>
                      sessions/{shortId(sid, 12, 4)}
                    </option>
                  ))}
                  <option value={mounts.shared}>shared ({mounts.shared})</option>
                  <option value={mounts.lake}>lake ({mounts.lake})</option>
                  <option value={mounts.skill_data}>skill_data ({mounts.skill_data})</option>
                </select>
              </>
            ) : null}
            {parentPath ? (
              <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => { void loadDir(parentPath) }} title="返回上级目录">
                <IconChevronUp />
                <span>上级</span>
              </button>
            ) : null}
            <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => { void loadDir(currentPath) }} disabled={loadingList} title="刷新目录">
              <IconRefresh />
            </button>
          </div>

          <div className="tsi-search-box">
            <label htmlFor={filterId} className="tsi-sr-only">筛选文件名</label>
            <IconSearch size={13} className="tsi-search-icon" />
            <input
              id={filterId}
              type="search"
              className="tsi-input tsi-search-input"
              placeholder="筛选当前目录文件…"
              value={nameFilter}
              onChange={e => setNameFilter(e.target.value)}
            />
          </div>
        </div>

        {breadcrumbs.length > 0 ? (
          <nav className="tsi-breadcrumbs tsi-mono" aria-label="当前目录路径">
            {breadcrumbs.map((crumb, idx) => (
              <span key={crumb.path} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                {idx > 0 ? <span style={{ opacity: 0.5 }}>/</span> : null}
                <button type="button" className="tsi-crumb tsi-mono" onClick={() => { void loadDir(crumb.path) }}>
                  {crumb.label}
                </button>
              </span>
            ))}
          </nav>
        ) : null}

        <div className="tsi-list-scroll tsi-scroll">
          {!listing?.active ? (
            <div className="tsi-empty">当前无活跃 Sandbox 实例。运行任务或唤醒沙箱后可浏览会话文件</div>
          ) : filteredEntries.length === 0 ? (
            <div className="tsi-empty">{nameFilter ? '没有匹配的文件' : '当前目录为空'}</div>
          ) : (
            filteredEntries.map(entry => (
              <button
                key={entry.path}
                type="button"
                className="tsi-row"
                data-selected={selectedFile === entry.path}
                onClick={() => {
                  if (entry.type === 'dir') {
                    setNameFilter('')
                    void loadDir(entry.path)
                  } else {
                    void loadFile(entry.path)
                  }
                }}
              >
                <div className="tsi-row-top">
                  <div className="tsi-row-title-wrap">
                    {entry.type === 'dir'
                      ? <IconFolder size={14} />
                      : <IconFile size={14} />}
                    <span className="tsi-row-title tsi-mono" title={entry.name}>
                      {entry.name}{entry.type === 'dir' ? '/' : ''}
                    </span>
                  </div>
                  {entry.type === 'file' && entry.size !== undefined ? (
                    <span className="tsi-meta-item tsi-tabular">{formatBytes(entry.size)}</span>
                  ) : null}
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="tsi-pane-right">
        {error ? (
          <div style={{ padding: '10px 14px 0' }}>
            <div className="tsi-notice" role="alert">{error}</div>
          </div>
        ) : null}

        {!selectedFile ? (
          <div className="tsi-empty">点击左侧文件以查看图片、表格、JSON 或文本尾部（支持一键下载）</div>
        ) : (
          <>
            <div className="tsi-log-toolbar">
              <span className="tsi-mono" style={{ fontSize: 12, fontWeight: 500, wordBreak: 'break-all', minWidth: 0 }}>
                {selectedFile}
              </span>
              <div className="tsi-detail-actions">
                {!selectedIsImage ? (
                  <>
                    {parsedTable ? (
                      <button
                        type="button"
                        className="tsi-btn tsi-btn-sm"
                        aria-pressed={structuredMode}
                        onClick={() => setStructuredMode(v => !v)}
                      >
                        {structuredMode ? '表格预览' : '原始文本'}
                      </button>
                    ) : null}
                    {prettyJson ? (
                      <button
                        type="button"
                        className="tsi-btn tsi-btn-sm"
                        aria-pressed={structuredMode}
                        onClick={() => setStructuredMode(v => !v)}
                      >
                        {structuredMode ? '格式化 JSON' : '原始文本'}
                      </button>
                    ) : null}
                    <select
                      className="tsi-select tsi-tabular"
                      value={tailBytes}
                      aria-label="读取尾部字节上限"
                      onChange={(e) => {
                        const next = Number(e.target.value)
                        setTailBytes(next)
                        void loadFile(selectedFile, next)
                      }}
                    >
                      <option value={65_536}>尾部 64 KiB</option>
                      <option value={262_144}>尾部 256 KiB</option>
                      <option value={524_288}>尾部 512 KiB</option>
                    </select>
                    {!(parsedTable && structuredMode) ? (
                      <button type="button" className="tsi-btn tsi-btn-sm" aria-pressed={wrapLines} onClick={() => setWrapLines(v => !v)}>
                        {wrapLines ? '换行: 开' : '换行: 关'}
                      </button>
                    ) : null}
                    <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => { void copyContent() }} disabled={!fileContent}>
                      {copied ? <IconCheck /> : <IconCopy />}
                      <span>{copied ? '已复制' : '复制'}</span>
                    </button>
                  </>
                ) : null}
                <a
                  className="tsi-btn tsi-btn-sm"
                  href={inspectorApi.rawFileUrl(selectedFile, true)}
                  download={selectedFileName}
                  title="下载原始文件（上限 20 MiB）"
                  style={{ textDecoration: 'none' }}
                >
                  <IconDownload size={12} />
                  <span>下载</span>
                </a>
                <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => { void loadFile(selectedFile) }} disabled={loadingFile} title="重新加载">
                  <IconRefresh />
                </button>
              </div>
            </div>

            {selectedIsImage ? (
              <div className="tsi-image-stage tsi-scroll">
                {imageLoadError ? (
                  <div className="tsi-notice" role="alert">
                    图片加载失败（可能沙箱已释放、文件超过 20 MiB 上限或文件已损坏），可点击上方「下载」重试
                  </div>
                ) : imagePreviewSrc ? (
                  <img
                    key={imagePreviewSrc}
                    src={imagePreviewSrc}
                    alt={selectedFileName ?? selectedFile}
                    className="tsi-image-preview"
                    onError={() => setImageLoadError(true)}
                  />
                ) : null}
              </div>
            ) : loadingFile && !fileContent ? (
              <div className="tsi-empty">正在读取文件…</div>
            ) : fileContent ? (
              <>
                <div className="tsi-toolbar" style={{ padding: '4px 14px', fontSize: 11 }}>
                  <span className="tsi-meta-item tsi-tabular">
                    已读取 {formatBytes(fileContent.bytesRead)}
                    {fileContent.truncated ? '（已截断，仅展示尾部；完整内容请下载）' : ''}
                  </span>
                  {parsedTable && structuredMode ? (
                    <span className="tsi-meta-item tsi-tabular">
                      {parsedTable.rows.length} 行 × {parsedTable.headers.length} 列
                      {parsedTable.truncatedRows ? '（仅展示前 100 行）' : ''}
                    </span>
                  ) : null}
                </div>
                {parsedTable && structuredMode ? (
                  <div className="tsi-table-wrap tsi-scroll">
                    <table className="tsi-table tsi-mono tsi-tabular">
                      <thead>
                        <tr>
                          <th className="tsi-table-idx">#</th>
                          {parsedTable.headers.map((head, colIdx) => (
                            <th key={colIdx} title={head}>{head || `col_${String(colIdx + 1)}`}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {parsedTable.rows.map((row, rowIdx) => (
                          <tr key={rowIdx}>
                            <td className="tsi-table-idx">{rowIdx + 1}</td>
                            {parsedTable.headers.map((_, colIdx) => {
                              const cell = row[colIdx] ?? ''
                              return <td key={colIdx} title={cell}>{cell}</td>
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <pre className="tsi-log-area tsi-scroll" data-wrap={String(wrapLines)}>
                    {(selectedIsJson && structuredMode && prettyJson ? prettyJson : fileContent.content) || '(空文件)'}
                  </pre>
                )}
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
