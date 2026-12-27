// Shipped by every current browser, but missing from TypeScript's DOM library
// (sync handles are only typed for workers).
interface FileSystemSyncAccessHandle {
  read(buffer: AllowSharedBufferSource, options?: { at?: number }): number;
  write(buffer: AllowSharedBufferSource, options?: { at?: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}
declare var FileSystemSyncAccessHandle: { prototype: FileSystemSyncAccessHandle };
interface FileSystemFileHandle {
  createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle>;
  move(parent: FileSystemDirectoryHandle, name: string): Promise<void>;
}
