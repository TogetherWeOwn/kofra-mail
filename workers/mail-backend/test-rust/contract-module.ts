import { loadRust } from './rust-module.ts';

// Typed callers for the slice 3 exports (crates/riaklo-mail-parse/src/abi_contract.rs).
type Raw = Awaited<ReturnType<typeof loadRust>>;
type Call = (...args: number[]) => number;

export type Contract = ReturnType<typeof wrap>;

export async function loadContract(): Promise<Contract> {
  return wrap(await loadRust());
}

function wrap(rust: Raw) {
  const fn = (name: string) => rust[name] as Call;
  // Copies the strings in (all allocations first: an allocation can move the memory), calls, frees.
  function withStrings<T>(strings: string[], call: (ptrs: number[]) => T): T {
    const ptrs = strings.map(s => rust.rmp_alloc(s.length));
    try {
      strings.forEach((s, k) => {
        const view = new Uint16Array(rust.memory.buffer, ptrs[k], s.length);
        for (let i = 0; i < s.length; i++) view[i] = s.charCodeAt(i);
      });
      return call(ptrs);
    } finally {
      strings.forEach((s, k) => rust.rmp_free(ptrs[k], s.length));
    }
  }
  function takeResult(): string {
    const out = new Uint16Array(rust.memory.buffer, rust.rmp_result_ptr(), rust.rmp_result_len());
    let text = '';
    for (let i = 0; i < out.length; i += 8192) text += String.fromCharCode(...out.subarray(i, i + 8192));
    rust.rmp_release();
    return text;
  }
  const predicate = (name: string) => (value: string): boolean => withStrings([value], ([ptr]) => fn(name)(ptr, value.length)) === 1;
  return {
    rust,
    // 'unsupported' means the Rust asks for the TypeScript.
    authVerdict(results: string | null, from: string, singleFrom: boolean): string {
      return withStrings([results ?? '', from], ([rp, fp]) => {
        const code = fn('rmp_auth_verdict')(rp, (results ?? '').length, fp, from.length, (singleFrom ? 1 : 0) | (results === null ? 2 : 0));
        if (code === 4) return takeResult();
        const word = ['unsupported', 'none', 'unaligned', 'pass'][code];
        if (word === undefined) throw new Error(`unknown verdict code ${code}`);
        return word;
      });
    },
    parseObjectKind(key: string): 'raw' | 'att' | null {
      const code = withStrings([key], ([ptr]) => fn('rmp_parse_object_key')(ptr, key.length));
      return code === 1 ? 'raw' : code === 2 ? 'att' : null;
    },
    isObjectDigest: predicate('rmp_is_object_digest'),
    isLinkHost: predicate('rmp_is_link_host'),
    isLinkFileName: predicate('rmp_is_link_file_name'),
    isLinkUploadId: predicate('rmp_is_link_upload_id'),
    mailboxName(workspaceId: string, mailboxId: string): string {
      withStrings([workspaceId, mailboxId], ([wp, mp]) => fn('rmp_mailbox_name')(wp, workspaceId.length, mp, mailboxId.length));
      return takeResult();
    },
    validObjectSize: (size: number, limit: number): boolean => fn('rmp_valid_object_size')(size, limit) === 1,
    exactBegin: (size: number, limit: number) => fn('rmp_exact_begin')(size, limit),
    exactPush: (len: number) => fn('rmp_exact_push')(len),
    exactFinish: () => fn('rmp_exact_finish')(),
    constant: (id: number) => fn('rmp_contract_constant')(id),
  };
}
