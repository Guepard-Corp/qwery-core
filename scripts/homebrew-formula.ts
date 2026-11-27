import { CLI_TARGETS, type CliTarget } from './npm-packaging';

export const PLACEHOLDER_SHA256 = '0'.repeat(64);

const RELEASES_URL = 'https://github.com/Guepard-Corp/qwery-core/releases/download';

export type TarballChecksums = Record<string, string>;

function homebrewArch(target: CliTarget): 'on_arm' | 'on_intel' {
  return target.cpu === 'arm64' ? 'on_arm' : 'on_intel';
}

function homebrewOs(target: CliTarget): 'on_macos' | 'on_linux' {
  return target.os === 'darwin' ? 'on_macos' : 'on_linux';
}

function platformBlock(target: CliTarget, version: string, checksums: TarballChecksums): string {
  const sha256 = checksums[target.releaseName];
  if (!sha256) throw new Error(`no sha256 for ${target.releaseName}`);
  return [
    `    ${homebrewArch(target)} do`,
    `      url "${RELEASES_URL}/v${version}/${target.releaseName}.tar.gz"`,
    `      sha256 "${sha256}"`,
    '    end',
  ].join('\n');
}

function osBlock(os: CliTarget['os'], version: string, checksums: TarballChecksums): string {
  const targets = CLI_TARGETS.filter((target) => target.os === os).sort((a, b) =>
    homebrewArch(a).localeCompare(homebrewArch(b)),
  );
  const [first] = targets;
  if (!first) throw new Error(`no release target for ${os}`);
  return [
    `  ${homebrewOs(first)} do`,
    targets.map((target) => platformBlock(target, version, checksums)).join('\n'),
    '  end',
  ].join('\n');
}

export function renderFormula(version: string, checksums: TarballChecksums): string {
  return `# typed: strict
# frozen_string_literal: true

# qwery, the AI data agent with a TUI, from its prebuilt release tarballs.
class Qwery < Formula
  desc "AI data agent with a TUI, talk to your data with confidence"
  homepage "https://qwery.run"
  license "MIT"

${osBlock('darwin', version, checksums)}

${osBlock('linux', version, checksums)}

  def install
    libexec.install "lib"
    env = {
      DYLD_LIBRARY_PATH:    libexec/"lib",
      LD_LIBRARY_PATH:      libexec/"lib",
      QWERY_INSTALL_SOURCE: "homebrew",
    }
    (bin/"qwery").write_env_script libexec/"lib/qwery-bin", env
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/qwery --version")
  end
end
`;
}
