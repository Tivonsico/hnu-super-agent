# Offline regression checks for the macOS source launcher. Run with ruby.
require 'digest'
require 'fileutils'
require 'open3'
require 'tmpdir'
Dir.mktmpdir('superdot-launcher-check-') do |root|
  repo = File.join(root,'checkout with spaces')
  wheel_dir = File.join(root,'wheel')
  wheel = File.join(root,'valid.whl')
  curl = File.join(root,'download')
  uv = File.join(wheel_dir,'uv-0.12.17.data','scripts','uv')
  launcher = File.join(repo,'SuperDot.command')
  FileUtils.mkdir_p([File.dirname(uv), File.join(repo,'message-layer')])
  File.write(uv, <<'SH')
#!/bin/sh
printf 'uv %s mirror=%s\n' "$*" "${SUPERDOT_DOWNLOAD_MIRROR:-}" >> "$TRACE"
case "$1:$2" in
    python:find) exit "${HAS_PYTHON:-1}" ;;
    python:install)
        if [ "${FAIL_PYTHON:-}" = "$*" ]; then exit 1; fi ;;
    run:--no-config) ;;
    *) exit 3 ;;
esac
SH
  File.write(curl, <<'SH')
#!/bin/sh
while [ "$#" -gt 0 ]; do
    case "$1" in
        https://*) url=$1 ;;
        -o) shift; output=$1 ;;
    esac
    shift
done
printf 'curl %s\n' "$url" >> "$TRACE"
case "$url" in
    https://files.pythonhosted.org/*)
        if [ "$CASE" = official_offline ]; then exit 28; fi
        printf 'wrong wheel bytes' > "$output" ;;
    https://pypi.tuna.tsinghua.edu.cn/*)
        if [ "$CASE" = bad_everywhere ]; then printf 'wrong wheel bytes' > "$output"
        else cp "$WHEEL" "$output"; fi ;;
    *) exit 3 ;;
esac
SH
  [uv, curl].each { |path| File.chmod(0o700, path) }
  raise unless system('zip','-q',wheel,'uv-0.12.17.data/scripts/uv',chdir:wheel_dir)
  digest = Digest::SHA256.file(wheel).hexdigest
  File.write(launcher, File.read(File.expand_path('../../../SuperDot.command', __dir__)).sub('/usr/bin/curl',curl).gsub(/sha=[a-f0-9]{64}/,"sha=#{digest}"))
  File.chmod(0o700,launcher)
  mirror = 'https://cdn.npmmirror.com/binaries/python-build-standalone'
  install = 'python install --no-config --no-bin'
  scenarios = {
    'official_corrupt' => {hosts:%w[files.pythonhosted.org pypi.tuna.tsinghua.edu.cn], args:[],
             fail:"#{install} 3.12.14", order:["#{install} 3.12.14", "#{install} --mirror #{mirror} 3.12.14"]},
    'official_offline' => {hosts:%w[files.pythonhosted.org pypi.tuna.tsinghua.edu.cn], args:[],
             order:["#{install} 3.12.14"]},
    'preferred_mirror' => {hosts:%w[pypi.tuna.tsinghua.edu.cn], args:['--mirror'],
             fail:"#{install} --mirror #{mirror} 3.12.14",
             order:["#{install} --mirror #{mirror} 3.12.14", "#{install} 3.12.14"]},
    'bad_everywhere' => {hosts:%w[files.pythonhosted.org pypi.tuna.tsinghua.edu.cn], args:[], order:[]},
  }
  scenarios.each do |name, opts|
    profile = File.join(root,name,'profile')
    trace = File.join(root,name+'.trace')
    env = { 'SUPERDOT_LAUNCHER_HOME'=>profile, 'WHEEL'=>wheel, 'TRACE'=>trace, 'CASE'=>name,
            'FAIL_PYTHON'=>opts[:fail], 'SUPERDOT_DOWNLOAD_MIRROR'=>nil }
    out, err, status = Open3.capture3(env, [launcher, launcher], *opts[:args])
    lines = File.readlines(trace,chomp:true)
    expected_hosts = lines.grep(/^curl /).map { |line| line.split('/')[2] }
    raise "#{name} download order: #{lines}" unless expected_hosts == opts[:hosts]
    got_install = lines.grep(/^uv python install/).map { |line| line.sub(/^uv /,'').split(' mirror=',2)[0] }
    raise "#{name} Python order: #{lines}" unless opts[:order] == got_install
    if name == 'bad_everywhere'
      raise "Unverified uv was installed" if status.success? || File.exist?(File.join(profile,'source-runtime','uv-0.12.17'))
      raise "Unverified uv was run" unless lines.grep(/^uv /).empty?
      raise "Missing checksum error: #{err}" unless err.include?('下载或校验失败')
    else
      raise "#{name} failed #{err}" unless status.success?
      raise "Missing launch: #{lines}" unless lines.any? { |line| line.start_with?('uv run ') }
      if name == 'preferred_mirror'
        raise 'Mode did not reach child' unless lines.last.end_with?('mirror=cn')
        raise 'Missing preferred mirror notice' unless out.include?('优先使用国内')
      else
        raise 'Missing switch hint' unless out.include?('--mirror') && out.include?('Ctrl+C')
      end
    end
    raise "Temp files left in #{profile}" unless Dir.glob(File.join(profile,'source-runtime','.uv.*')).empty?
    puts "#{name}: verified"
  end
  trace = File.join(root,'warm.trace')
  profile = File.join(root,'preferred_mirror','profile')
  out, err, status = Open3.capture3({'SUPERDOT_LAUNCHER_HOME'=>profile, 'TRACE'=>trace, 'HAS_PYTHON'=>'0'},[launcher,launcher],'--mirror')
  raise err unless status.success?
  raise 'Warm startup tried downloading' if File.read(trace).match?(/^curl |^uv python install/)
  puts 'warm cache: verified'
end
