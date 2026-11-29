#!/usr/bin/env ruby
# Prepara el proyecto de Xcode para compilarlo en CI (sin abrir Xcode a mano). Lo que hace, igual que la guía IOS.md:
#   1. agrega el paquete firebase-ios-sdk (FirebaseCore + FirebaseMessaging) que usa AppDelegate.swift
#   2. mete GoogleService-Info.plist en los recursos de la app (el workflow lo escribe desde un secret)
#   3. activa el entitlement de notificaciones push y el Team de Apple
# Uso: ruby preparar.rb <ruta a App.xcodeproj> <TEAM_ID>
require 'xcodeproj'

ruta, team = ARGV
abort 'Uso: preparar.rb <App.xcodeproj> <TEAM_ID>' unless ruta && team

proj = Xcodeproj::Project.open(ruta)
target = proj.targets.find { |t| t.name == 'App' } or abort 'No encuentro el target App'

# 1. Firebase por Swift Package Manager (idempotente: si ya está, no lo repite)
url = 'https://github.com/firebase/firebase-ios-sdk'
pkg = proj.root_object.package_references.find { |p| p.respond_to?(:repositoryURL) && p.repositoryURL == url }
unless pkg
  pkg = proj.new(Xcodeproj::Project::Object::XCRemoteSwiftPackageReference)
  pkg.repositoryURL = url
  pkg.requirement = { 'kind' => 'upToNextMajorVersion', 'minimumVersion' => '11.0.0' }
  proj.root_object.package_references << pkg
end

%w[FirebaseCore FirebaseMessaging].each do |producto|
  next if target.package_product_dependencies.any? { |d| d.product_name == producto }
  dep = proj.new(Xcodeproj::Project::Object::XCSwiftPackageProductDependency)
  dep.package = pkg
  dep.product_name = producto
  target.package_product_dependencies << dep
  bf = proj.new(Xcodeproj::Project::Object::PBXBuildFile)
  bf.product_ref = dep
  target.frameworks_build_phase.files << bf
end

# 2. GoogleService-Info.plist como recurso de la app
grupo = proj.main_group['App'] or abort 'No encuentro el grupo App'
unless grupo.files.any? { |f| f.path == 'GoogleService-Info.plist' }
  ref = grupo.new_file('GoogleService-Info.plist')
  target.resources_build_phase.add_file_reference(ref)
end

# Manifiesto de privacidad (Apple lo exige desde 2024)
unless grupo.files.any? { |f| f.path == 'PrivacyInfo.xcprivacy' }
  ref = grupo.new_file('PrivacyInfo.xcprivacy')
  target.resources_build_phase.add_file_reference(ref)
end

# 3. Entitlements (push) y firma automática con el Team
unless grupo.files.any? { |f| f.path == 'App.entitlements' }
  grupo.new_file('App.entitlements')
end
target.build_configurations.each do |c|
  c.build_settings['CODE_SIGN_ENTITLEMENTS'] = 'App/App.entitlements'
  c.build_settings['DEVELOPMENT_TEAM'] = team
  c.build_settings['CODE_SIGN_STYLE'] = 'Automatic'
end

proj.save
puts 'Proyecto preparado: Firebase, GoogleService-Info.plist, push y Team.'
