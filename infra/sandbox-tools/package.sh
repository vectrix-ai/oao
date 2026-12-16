#!/bin/sh
set -eu

# Keep /usr and /etc relative to the extracted bundle. Never replace the
# guest's libc, configure its package manager or require root in the guest.
root=/tools
mkdir -p "$root"/bin "$root"/usr/bin "$root"/usr/lib "$root"/usr/share "$root"/etc /out
cp -a /usr/lib/python3 /usr/lib/python3.11 /usr/lib/libreoffice /usr/lib/x86_64-linux-gnu "$root/usr/lib/"
cp -a /etc/libreoffice /etc/alternatives "$root/etc/"
cp -a /usr/share/zoneinfo /usr/share/libreoffice /usr/share/fonts /usr/share/poppler "$root/usr/share/"
cp -a /usr/bin/python3.11 /usr/bin/rg "$root/usr/bin/"
dpkg-query -L poppler-utils | grep '^/usr/bin/' | xargs cp -t "$root/usr/bin/"
dpkg-query -L libc6 | grep '^/lib/x86_64-linux-gnu/.*\.so' | while read -r lib; do
  rm -f "$root/usr$lib"
done
find "$root" -name __pycache__ -type d -prune -exec rm -rf {} +
# Debian packages contain absolute symlinks, including LibreOffice's registry.
cd "$root"
find . -type l -lname '/*' | while read -r link; do
  target=$(readlink "$link")
  ln -sfn "$(realpath -ms --relative-to="$(dirname "$link")" "$root$target")" "$link"
done
sed -i 's|file:///usr/lib/libreoffice|${ORIGIN}/..|g; s|file:///etc/libreoffice|${ORIGIN}/../../../../etc/libreoffice|g' usr/lib/libreoffice/program/*rc
sed -i 's|pathlib.Path("/usr/share/zoneinfo/\([^"]*\)")|pathlib.Path(os.environ["PYTZ_TZDATADIR"], "\1")|g' usr/lib/python3/dist-packages/pytz/__init__.py
echo '<fontconfig><dir prefix="relative">../share/fonts</dir></fontconfig>' > usr/lib/fonts.conf
# Resolve extension libraries from the relocated tree without overriding the
# dynamic loader environment of programs started by the agent's Python code.
patchelf --force-rpath --set-rpath '$ORIGIN/../lib/x86_64-linux-gnu' usr/bin/python3.11
cp /build/launch.sh bin/launch
chmod 755 bin/launch
for command in python python3 oao-python soffice libreoffice rg $(ls usr/bin/pdf* | xargs -n1 basename); do
  ln -s launch "bin/$command"
done
dpkg-query -W > versions.txt
mkdir licenses
for notice in /usr/share/doc/*/copyright; do
  cp -L "$notice" "licenses/$(basename "$(dirname "$notice")")"
done
cp -a /usr/share/common-licenses licenses/
# Keep identical bundle contents on the same snapshot cache key.
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -czf /out/tools.tar.gz .
