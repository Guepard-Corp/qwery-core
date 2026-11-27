import { describe, expect, test } from 'bun:test';
import { renderFormula } from '../homebrew-formula';

const checksums = {
  'qwery-macos-aarch64': 'a'.repeat(64),
  'qwery-macos-x86_64': 'b'.repeat(64),
  'qwery-linux-x86_64': 'c'.repeat(64),
  'qwery-linux-aarch64': 'd'.repeat(64),
};

function blockOf(formula: string, os: string, arch: string): string {
  const osBlock = formula.split(`  ${os} do\n`)[1]?.split('\n  end\n')[0] ?? '';
  return osBlock.split(`    ${arch} do\n`)[1]?.split('\n    end')[0] ?? '';
}

describe('renderFormula', () => {
  test('pins the version and every platform tarball with its checksum', () => {
    const formula = renderFormula('1.4.0', checksums);
    expect(blockOf(formula, 'on_macos', 'on_arm')).toContain('/v1.4.0/qwery-macos-aarch64.tar.gz');
    expect(blockOf(formula, 'on_macos', 'on_intel')).toContain(`sha256 "${'b'.repeat(64)}"`);
    expect(blockOf(formula, 'on_linux', 'on_arm')).toContain('qwery-linux-aarch64.tar.gz');
    expect(blockOf(formula, 'on_linux', 'on_intel')).toContain(`sha256 "${'c'.repeat(64)}"`);
  });

  test('marks the install as managed by Homebrew so the binary does not update itself', () => {
    expect(renderFormula('1.4.0', checksums)).toContain('QWERY_INSTALL_SOURCE: "homebrew"');
  });

  test('checks the installed binary with --version', () => {
    expect(renderFormula('1.4.0', checksums)).toContain('shell_output("#{bin}/qwery --version")');
  });

  test('refuses to render without a checksum for every platform', () => {
    const { 'qwery-linux-aarch64': _missing, ...partial } = checksums;
    expect(() => renderFormula('1.4.0', partial)).toThrow('no sha256 for qwery-linux-aarch64');
  });
});
