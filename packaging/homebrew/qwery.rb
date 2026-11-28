# typed: strict
# frozen_string_literal: true

# qwery, the AI data agent with a TUI, from its prebuilt release tarballs.
class Qwery < Formula
  desc "AI data agent with a TUI, talk to your data with confidence"
  homepage "https://qwery.run"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/Guepard-Corp/qwery-core/releases/download/v0.2.6/qwery-macos-aarch64.tar.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
    on_intel do
      url "https://github.com/Guepard-Corp/qwery-core/releases/download/v0.2.6/qwery-macos-x86_64.tar.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/Guepard-Corp/qwery-core/releases/download/v0.2.6/qwery-linux-aarch64.tar.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
    on_intel do
      url "https://github.com/Guepard-Corp/qwery-core/releases/download/v0.2.6/qwery-linux-x86_64.tar.gz"
      sha256 "0000000000000000000000000000000000000000000000000000000000000000"
    end
  end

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
